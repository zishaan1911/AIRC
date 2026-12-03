import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SESSION_COOKIE = 'airc_sid';
const SESSION_TTL_MS = 24 * 60 * 60_000;

/** Load AIRC_TOKEN from env or persist a generated 32-byte hex token. */
export function loadOrCreateToken(tokenFile = path.join(process.cwd(), '.airc-token')) {
  if (process.env.AIRC_TOKEN) return process.env.AIRC_TOKEN.trim();
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  return token;
}

/** Constant-time token comparison without leaking length. */
export function verifyToken(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/** In-memory session store with 24h TTL. */
export function createSessionStore(ttlMs = SESSION_TTL_MS) {
  const sessions = new Map();
  return {
    create() {
      const id = crypto.randomBytes(32).toString('hex');
      sessions.set(id, Date.now() + ttlMs);
      return id;
    },
    has(id) {
      if (!id) return false;
      const exp = sessions.get(id);
      if (!exp) return false;
      if (Date.now() > exp) {
        sessions.delete(id);
        return false;
      }
      return true;
    },
    delete(id) {
      if (id) sessions.delete(id);
    },
    cookieHeader(req, id, clear = false) {
      const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.AIRC_SECURE_COOKIE === '1';
      const parts = [
        `${SESSION_COOKIE}=${clear ? '' : encodeURIComponent(id)}`,
        'HttpOnly',
        'SameSite=Strict',
        'Path=/',
        clear ? 'Max-Age=0' : `Max-Age=${Math.floor(ttlMs / 1000)}`
      ];
      if (secure) parts.push('Secure');
      return parts.join('; ');
    }
  };
}

/** Per-IP failed-login rate limiter. */
export function createRateLimiter({ max = 5, windowMs = 15 * 60_000 } = {}) {
  const hits = new Map();
  return {
    isBlocked(ip) {
      const entry = hits.get(ip);
      if (!entry) return false;
      if (Date.now() > entry.resetAt) {
        hits.delete(ip);
        return false;
      }
      return entry.count >= max;
    },
    recordFailure(ip) {
      const now = Date.now();
      const entry = hits.get(ip);
      if (!entry || now > entry.resetAt) {
        hits.set(ip, { count: 1, resetAt: now + windowMs });
      } else {
        entry.count += 1;
      }
    },
    reset(ip) {
      hits.delete(ip);
    }
  };
}

export function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

export function isAuthenticated(req, sessions, expectedToken) {
  const bearer = getBearerToken(req);
  if (bearer && (verifyToken(bearer, expectedToken) || sessions.has(bearer))) return true;
  const cookies = parseCookies(req.headers.cookie);
  return sessions.has(cookies[SESSION_COOKIE]);
}

export function checkCsrf(req, expectedToken, sessions) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (req.headers['x-requested-with'] === 'airc') return true;
  const bearer = getBearerToken(req);
  return Boolean(bearer && (verifyToken(bearer, expectedToken) || sessions?.has(bearer)));
}

export function applyCors(req, res, allowedOrigins = []) {
  const origin = req.headers.origin;
  if (!origin || !allowedOrigins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('Vary', 'Origin');
  return true;
}

/** Resolve inputPath and ensure it stays inside one of allowedRoots. */
export function resolveSafePath(inputPath, allowedRoots) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new Error('Path is required');
  }
  const resolved = path.resolve(inputPath);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const target = norm(resolved);
  for (const root of allowedRoots) {
    const base = norm(path.resolve(root));
    if (target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
      return resolved;
    }
  }
  throw new Error('Path is outside allowed roots');
}

export function getAllowedRoots() {
  const raw = process.env.AIRC_ROOTS;
  if (!raw) return [process.cwd()];
  const roots = raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(s));
  return roots.length ? roots : [process.cwd()];
}

export function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://accounts.google.com; frame-src https://accounts.google.com; connect-src 'self' https://*.ts.net http://127.0.0.1:* http://localhost:* https://accounts.google.com; style-src 'self' 'unsafe-inline' https://accounts.google.com"
  );
}
