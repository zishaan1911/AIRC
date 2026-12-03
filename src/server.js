import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openInIde, runTerminalCommand } from './actions.js';
import * as antigravity from './adapters/antigravity.js';
import * as claude from './adapters/claude.js';
import * as cursor from './adapters/cursor.js';
import { resolveCursorAgentBin } from './bins.js';
import { loadConfig } from './config.js';
import { createApprovalQueue, createEventBus } from './events.js';
import { verifyGoogleIdToken } from './googleAuth.js';
import {
  applyCors,
  checkCsrf,
  createRateLimiter,
  createSessionStore,
  getBearerToken,
  isAuthenticated,
  loadOrCreateToken,
  parseCookies,
  resolveSafePath,
  setSecurityHeaders,
  verifyToken
} from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/logo.svg': { file: 'logo.svg', type: 'image/svg+xml' },
  '/logo.png': { file: 'logo.png', type: 'image/png' }
};
const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createServer(options = {}) {
  const cfg = loadConfig(options.configFile);
  const token = options.token || loadOrCreateToken(options.tokenFile);
  const allowedRoots = options.allowedRoots || cfg.allowedRoots;
  const allowedOrigins = options.allowedOrigins || cfg.allowedOrigins;
  const googleClientId = options.googleClientId ?? cfg.googleClientId;
  const allowedEmail = options.allowedEmail ?? cfg.allowedEmail;
  const sessions = createSessionStore();
  const rateLimiter = createRateLimiter();
  const bus = createEventBus();
  const approvals = createApprovalQueue(bus);
  const tasks = new Map();

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    applyCors(req, res, allowedOrigins);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      const { file, type } = STATIC_FILES[pathname];
      try {
        const content = fs.readFileSync(path.join(PUBLIC_DIR, file));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(content);
      } catch {
        sendJson(res, 404, { error: 'Not found' });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/auth-config') {
      return sendJson(res, 200, {
        googleClientId,
        googleEnabled: Boolean(googleClientId && allowedEmail)
      });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const ip = req.socket.remoteAddress || 'unknown';
      if (rateLimiter.isBlocked(ip)) return sendJson(res, 429, { error: 'Too many failed attempts' });
      try {
        const body = await readJson(req);
        if (!verifyToken(body.token, token)) {
          rateLimiter.recordFailure(ip);
          return sendJson(res, 401, { error: 'Invalid token' });
        }
        rateLimiter.reset(ip);
        const sid = sessions.create();
        res.setHeader('Set-Cookie', sessions.cookieHeader(req, sid));
        return sendJson(res, 200, { ok: true, sessionToken: sid });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/api/login/google') {
      const ip = req.socket.remoteAddress || 'unknown';
      if (rateLimiter.isBlocked(ip)) return sendJson(res, 429, { error: 'Too many failed attempts' });
      try {
        const body = await readJson(req);
        const user = await verifyGoogleIdToken(body.credential, {
          clientId: googleClientId,
          allowedEmail,
          getJwks: options.getJwks
        });
        rateLimiter.reset(ip);
        const sid = sessions.create();
        res.setHeader('Set-Cookie', sessions.cookieHeader(req, sid));
        return sendJson(res, 200, { ok: true, sessionToken: sid, email: user.email });
      } catch (err) {
        rateLimiter.recordFailure(ip);
        return sendJson(res, err.status || 401, { error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const cookies = parseCookies(req.headers.cookie);
      sessions.delete(cookies.airc_sid);
      sessions.delete(getBearerToken(req));
      res.setHeader('Set-Cookie', sessions.cookieHeader(req, '', true));
      return sendJson(res, 200, { ok: true });
    }

    if (!pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (!isAuthenticated(req, sessions, token)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    if (!checkCsrf(req, token, sessions)) {
      return sendJson(res, 403, { error: 'Missing CSRF header' });
    }

    try {
      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, {
          targets: ['claude', 'claude-cursor', 'cursor', 'antigravity'],
          roots: allowedRoots,
          activeTasks: Array.from(tasks.values(), ({ id, target, cwd, sessionId }) => ({ id, target, cwd, sessionId })),
          pendingApprovals: approvals.list(),
          antigravityConfigured: antigravity.isAntigravityConfigured(),
          cursorAgentAvailable: Boolean(resolveCursorAgentBin())
        });
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        return bus.subscribe(res);
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const target = url.searchParams.get('target') || 'claude';
        const cwdParam = url.searchParams.get('cwd');
        const cwd = cwdParam ? resolveSafePath(cwdParam, allowedRoots) : allowedRoots[0];
        if (target === 'claude' || target === 'claude-cursor') {
          return sendJson(res, 200, { sessions: claude.listSessions(cwd) });
        }
        if (target === 'cursor') {
          return sendJson(res, 200, { sessions: cursor.listSessions(allowedRoots) });
        }
        if (target === 'antigravity') {
          return sendJson(res, 200, { sessions: await antigravity.listSessions() });
        }
        return sendJson(res, 400, { error: 'Unknown target' });
      }

      const messagesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'GET' && messagesMatch) {
        const sessionId = decodeURIComponent(messagesMatch[1]);
        const target = url.searchParams.get('target') || 'claude';
        const cwdParam = url.searchParams.get('cwd');
        const cwd = cwdParam ? resolveSafePath(cwdParam, allowedRoots) : allowedRoots[0];
        if (target === 'claude' || target === 'claude-cursor') {
          return sendJson(res, 200, { messages: claude.getSessionMessages(sessionId, cwd) });
        }
        if (target === 'antigravity') {
          return sendJson(res, 200, { messages: await antigravity.getSessionMessages(sessionId) });
        }
        return sendJson(res, 200, { messages: [] });
      }

      if (req.method === 'POST' && pathname === '/api/prompt') {
        const body = await readJson(req);
        const { target = 'claude', prompt, cwd, sessionId, requireApproval = false, model, title } = body;
        if (typeof prompt !== 'string' || !prompt.trim()) {
          return sendJson(res, 400, { error: 'Prompt is required' });
        }
        const safeCwd = resolveSafePath(cwd || allowedRoots[0], allowedRoots);
        const taskId = crypto.randomUUID();

        const startTask = async () => {
          if (requireApproval) {
            const { approved } = await approvals.request({
              target,
              kind: 'prompt',
              title: `Run ${target} prompt`,
              detail: `${safeCwd}\n${prompt}`
            });
            if (!approved) {
              bus.emit('chunk', { taskId, target, text: '[Prompt rejected]\n' });
              bus.emit('task_done', { taskId, target, code: -1, status: 'rejected' });
              return;
            }
          }
          if (target === 'claude' || target === 'claude-cursor') {
            claude.runPrompt({ taskId, target, prompt, cwd: safeCwd, sessionId, bus, approvals, tasks });
          } else if (target === 'cursor') {
            cursor.runPrompt({ taskId, prompt, cwd: safeCwd, bus, tasks });
          } else if (target === 'antigravity') {
            await antigravity.runPrompt({ taskId, prompt, cwd: safeCwd, sessionId, title, model, bus, approvals, tasks });
          } else {
            bus.emit('task_done', { taskId, target, code: -1, error: 'Unknown target' });
          }
        };

        void startTask();
        return sendJson(res, 202, { taskId });
      }

      const stopMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/stop$/);
      if (req.method === 'POST' && stopMatch) {
        const task = tasks.get(stopMatch[1]);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        task.stop();
        return sendJson(res, 200, { ok: true });
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        const body = await readJson(req);
        const ok = approvals.resolve(approvalMatch[1], Boolean(body.approved), body.note || '');
        if (!ok) return sendJson(res, 404, { error: 'Approval not found' });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/ide/open') {
        const body = await readJson(req);
        const result = openInIde({ ide: body.ide || 'cursor', targetPath: body.path || allowedRoots[0], line: body.line, allowedRoots });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/terminal') {
        const body = await readJson(req);
        const taskId = crypto.randomUUID();
        void runTerminalCommand({
          taskId,
          command: body.command,
          cwd: body.cwd || allowedRoots[0],
          requireApproval: body.requireApproval !== false,
          allowedRoots,
          bus,
          approvals,
          tasks
        }).catch((err) => bus.emit('task_done', { taskId, target: 'terminal', code: -1, error: err.message }));
        return sendJson(res, 202, { taskId });
      }

      if (req.method === 'POST' && pathname === '/api/antigravity/config') {
        const body = await readJson(req);
        const configured = antigravity.setAntigravityConfig({
          address: body.address,
          csrfToken: body.csrfToken,
          projectId: body.projectId
        });
        return sendJson(res, 200, { antigravityConfigured: configured });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message });
    }
  });

  server.on('close', () => bus.closeAll());
  return { server, token, approvals, bus };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig();
  const { server, token } = createServer();
  server.listen(cfg.port, cfg.host, () => {
    console.log(`AIRC listening on http://${cfg.host}:${cfg.port}`);
    console.log(`Access token: ${token}`);
    console.log(`Google Sign-In: ${cfg.googleClientId && cfg.allowedEmail ? `enabled for ${cfg.allowedEmail}` : 'token-only'}`);
    console.log(`Allowed roots: ${cfg.allowedRoots.join(', ')}`);
    console.log('Web UI: https://zishaan1911.github.io/AIRC/  (Tailscale: tailscale serve --bg 4173)');
  });
}
