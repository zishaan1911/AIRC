import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveClaudeBin } from '../bins.js';

function encodeProjectDir(cwd) {
  return path.resolve(cwd).replace(/[:\\/]/g, '-');
}

function readFirstPrompt(filePath) {
  try {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 8192);
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.type === 'user' && obj.message?.content) {
        const c = obj.message.content;
        const text = typeof c === 'string' ? c : c.find((p) => p.type === 'text')?.text || '';
        if (text) return text.slice(0, 80);
      }
    }
  } catch {}
  return '';
}

/** List recent Claude Code / Claude-in-Cursor sessions from ~/.claude/projects. */
export function listSessions(cwd) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) return [];
  const dirs = cwd
    ? [path.join(root, encodeProjectDir(cwd))].filter((d) => fs.existsSync(d))
    : fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));

  const items = [];
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const full = path.join(dir, entry.name);
      const stat = fs.statSync(full);
      items.push({
        id: entry.name.slice(0, -6),
        title: readFirstPrompt(full) || entry.name.slice(0, -6),
        updatedAt: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs
      });
    }
  }
  return items.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 20).map(({ mtimeMs, ...rest }) => rest);
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

/** Read user and assistant messages from a Claude JSONL session file. */
export function getSessionMessages(sessionId, cwd) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error('Invalid session ID');
  }
  const root = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) return [];

  const candidateDirs = cwd
    ? [path.join(root, encodeProjectDir(cwd))]
    : fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));

  let filePath = '';
  for (const dir of candidateDirs) {
    const p = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) {
      filePath = p;
      break;
    }
  }
  if (!filePath) return [];

  const messages = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type !== 'user' && obj.type !== 'assistant') continue;
      const text = extractMessageText(obj.message?.content).trim();
      if (!text) continue;
      messages.push({ role: obj.type, text, timestamp: obj.timestamp || '' });
    } catch {}
  }
  return messages.slice(-100);
}

function extractText(msg) {
  if (msg.type === 'stream_event' && msg.event?.delta?.type === 'text_delta') {
    return msg.event.delta.text || '';
  }
  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    return msg.message.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
  }
  return '';
}

/** Run a Claude Code or Claude-in-Cursor prompt with streaming NDJSON output. */
export function runPrompt({ taskId, target, prompt, cwd, sessionId, allowedTools = [], bus, approvals, tasks }) {
  const args = ['-p', prompt, '--verbose', '--output-format', 'stream-json', '--include-partial-messages'];
  if (sessionId) args.push('--resume', sessionId);
  if (allowedTools.length) args.push('--allowedTools', ...allowedTools);

  const child = spawn(resolveClaudeBin(), args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const task = {
    id: taskId,
    target,
    cwd,
    sessionId: sessionId || null,
    stop: () => child.kill()
  };
  tasks.set(taskId, task);

  let buf = '';
  let stderr = '';
  let streamedAny = false;
  let denials = [];

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.session_id) task.sessionId = msg.session_id;
        if (msg.type === 'stream_event' && msg.event?.delta?.type === 'text_delta') {
          streamedAny = true;
          bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text: msg.event.delta.text || '' });
        } else if (msg.type === 'assistant' && !streamedAny) {
          const text = extractText(msg);
          if (text) bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text });
        } else if (msg.type === 'result') {
          if (Array.isArray(msg.permission_denials)) denials = msg.permission_denials;
          if (!streamedAny && msg.result) {
            bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text: msg.result });
          }
        }
      } catch {
        bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text: line + '\n' });
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderr += text;
    bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text, stream: 'stderr' });
  });

  child.on('error', (err) => {
    tasks.delete(taskId);
    bus.emit('task_done', { taskId, target, sessionId: task.sessionId, code: -1, error: err.message });
  });

  child.on('close', async (code) => {
    tasks.delete(taskId);
    // shortcut: uses permission_denials + --resume --allowedTools instead of MCP permission-prompt-tool; upgrade if mid-turn blocking is required
    if (denials.length && task.sessionId && approvals) {
      const tools = [...new Set(denials.map((d) => d.tool_name).filter(Boolean))];
      const detail = denials.map((d) => `${d.tool_name}: ${JSON.stringify(d.tool_input || {})}`).join('\n');
      const { approved } = await approvals.request({
        target,
        kind: 'tool',
        title: `Allow Claude tool(s): ${tools.join(', ')}`,
        detail
      });
      if (approved) {
        bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text: `\n[Approved ${tools.join(', ')}; resuming...]\n` });
        runPrompt({
          taskId,
          target,
          prompt: 'Approved. Proceed with the requested tool call.',
          cwd,
          sessionId: task.sessionId,
          allowedTools: [...allowedTools, ...tools],
          bus,
          approvals,
          tasks
        });
        return;
      }
      bus.emit('chunk', { taskId, target, sessionId: task.sessionId, text: '\n[Tool approval rejected]\n' });
    }
    bus.emit('task_done', { taskId, target, sessionId: task.sessionId, code, stderr: stderr.trim() || undefined });
  });
}
