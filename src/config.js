import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ORIGINS = [
  'https://zishaan1911.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173'
];

/** Load local .airc-config.json merged with environment variable overrides. */
export function loadConfig(configFile = path.join(process.cwd(), '.airc-config.json')) {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch {}

  const envRoots = process.env.AIRC_ROOTS
    ? process.env.AIRC_ROOTS.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
    : null;
  const fileRoots = Array.isArray(file.allowedRoots)
    ? file.allowedRoots.map((s) => String(s).trim()).filter(Boolean)
    : null;
  const allowedRoots = (envRoots?.length ? envRoots : fileRoots?.length ? fileRoots : [process.cwd()]).map((p) =>
    path.resolve(p)
  );

  const envOrigins = process.env.AIRC_ALLOWED_ORIGINS
    ? process.env.AIRC_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const fileOrigins = Array.isArray(file.allowedOrigins)
    ? file.allowedOrigins.map((s) => String(s).trim()).filter(Boolean)
    : null;

  return {
    allowedEmail: (process.env.AIRC_ALLOWED_EMAIL || file.allowedEmail || '').trim(),
    googleClientId: (process.env.AIRC_GOOGLE_CLIENT_ID || file.googleClientId || '').trim(),
    allowedRoots,
    allowedOrigins: envOrigins?.length ? envOrigins : fileOrigins?.length ? fileOrigins : DEFAULT_ORIGINS,
    port: Number(process.env.AIRC_PORT || file.port || 4173),
    host: (process.env.AIRC_HOST || file.host || '127.0.0.1').trim()
  };
}
