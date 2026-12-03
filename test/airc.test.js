import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getSessionMessages as getAntigravityMessages, parseAgyStreamLine } from '../src/adapters/antigravity.js';
import { createApprovalQueue, createEventBus } from '../src/events.js';
import { verifyGoogleIdToken } from '../src/googleAuth.js';
import { checkCsrf, createRateLimiter, resolveSafePath, verifyToken } from '../src/security.js';
import { createServer } from '../src/server.js';

function signTestJwt(payload, privateKey, kid = 'test-kid') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

test('verifyToken handles valid, invalid, and mismatched lengths', () => {
  assert.equal(verifyToken('secret-123', 'secret-123'), true);
  assert.equal(verifyToken('secret-124', 'secret-123'), false);
  assert.equal(verifyToken('short', 'secret-123'), false);
  assert.equal(verifyToken('', 'secret-123'), false);
});

test('rateLimiter blocks after max failures', () => {
  const rl = createRateLimiter({ max: 2, windowMs: 60_000 });
  assert.equal(rl.isBlocked('1.2.3.4'), false);
  rl.recordFailure('1.2.3.4');
  assert.equal(rl.isBlocked('1.2.3.4'), false);
  rl.recordFailure('1.2.3.4');
  assert.equal(rl.isBlocked('1.2.3.4'), true);
  rl.reset('1.2.3.4');
  assert.equal(rl.isBlocked('1.2.3.4'), false);
});

test('resolveSafePath allows paths inside root and rejects traversal', () => {
  const root = path.resolve(process.cwd());
  assert.equal(resolveSafePath(root, [root]), root);
  assert.equal(resolveSafePath(path.join(root, 'src', 'server.js'), [root]), path.join(root, 'src', 'server.js'));
  assert.throws(() => resolveSafePath(path.join(root, '..', 'outside'), [root]), /outside/);
});

test('checkCsrf requires X-Requested-With or Bearer token on POST', () => {
  assert.equal(checkCsrf({ method: 'GET', headers: {} }, 'tok'), true);
  assert.equal(checkCsrf({ method: 'POST', headers: {} }, 'tok'), false);
  assert.equal(checkCsrf({ method: 'POST', headers: { 'x-requested-with': 'airc' } }, 'tok'), true);
  assert.equal(checkCsrf({ method: 'POST', headers: { authorization: 'Bearer tok' } }, 'tok'), true);
});

test('approvalQueue resolves approve, reject, and timeout', async () => {
  const bus = createEventBus();
  const q = createApprovalQueue(bus);

  const p1 = q.request({ target: 'claude', kind: 'tool', title: 'Edit file', detail: 'app.js' });
  assert.equal(q.list().length, 1);
  const id1 = q.list()[0].id;
  assert.equal(q.resolve(id1, true, 'ok'), true);
  assert.deepEqual(await p1, { approved: true, note: 'ok' });
  assert.equal(q.list().length, 0);

  const p2 = q.request({ target: 'terminal', kind: 'shell', title: 'Run', detail: 'rm', timeoutMs: 25 });
  assert.equal((await p2).approved, false);
});

test('HTTP server auth, CSRF, path guard, and approval round-trip', async (t) => {
  const { server, token, approvals } = createServer({
    token: 'test-token-abc',
    allowedRoots: [process.cwd()]
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);

  const html = await fetch(`${base}/`);
  assert.equal(html.status, 200);

  const unauth = await fetch(`${base}/api/state`);
  assert.equal(unauth.status, 401);

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'airc' },
    body: JSON.stringify({ token })
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie');
  assert.match(cookie, /airc_sid=/);
  assert.match(cookie, /HttpOnly/);
  const sidCookie = cookie.split(';')[0];

  const stateRes = await fetch(`${base}/api/state`, { headers: { Cookie: sidCookie } });
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  assert.deepEqual(stateJson.targets, ['claude', 'claude-cursor', 'cursor', 'antigravity']);

  const noCsrf = await fetch(`${base}/api/prompt`, {
    method: 'POST',
    headers: { Cookie: sidCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'claude', prompt: 'hi' })
  });
  assert.equal(noCsrf.status, 403);

  const badPath = await fetch(`${base}/api/ide/open`, {
    method: 'POST',
    headers: { Cookie: sidCookie, 'Content-Type': 'application/json', 'X-Requested-With': 'airc' },
    body: JSON.stringify({ ide: 'cursor', path: path.resolve(process.cwd(), '..', 'nope') })
  });
  assert.equal(badPath.status, 400);

  const pending = approvals.request({ target: 'terminal', kind: 'shell', title: 'Test', detail: 'echo 1' });
  const approvalId = approvals.list()[0].id;
  const approveRes = await fetch(`${base}/api/approvals/${approvalId}`, {
    method: 'POST',
    headers: { Cookie: sidCookie, 'Content-Type': 'application/json', 'X-Requested-With': 'airc' },
    body: JSON.stringify({ approved: true })
  });
  assert.equal(approveRes.status, 200);
  assert.equal((await pending).approved, true);
});

test('verifyGoogleIdToken validates RS256 signature, claims, and allowedEmail', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const getJwks = async () => [jwk];
  const baseClaims = {
    iss: 'https://accounts.google.com',
    aud: 'client-123',
    exp: Math.floor(Date.now() / 1000) + 300,
    email: 'User@Example.com',
    email_verified: true
  };

  const valid = signTestJwt(baseClaims, privateKey, 'k1');
  const user = await verifyGoogleIdToken(valid, { clientId: 'client-123', allowedEmail: 'user@example.com', getJwks });
  assert.equal(user.email, 'User@Example.com');

  await assert.rejects(
    verifyGoogleIdToken(signTestJwt({ ...baseClaims, email: 'other@example.com' }, privateKey, 'k1'), {
      clientId: 'client-123',
      allowedEmail: 'user@example.com',
      getJwks
    }),
    /Unauthorized/
  );
  await assert.rejects(
    verifyGoogleIdToken(signTestJwt({ ...baseClaims, email_verified: false }, privateKey, 'k1'), {
      clientId: 'client-123',
      allowedEmail: 'user@example.com',
      getJwks
    }),
    /not verified/
  );
  await assert.rejects(
    verifyGoogleIdToken(signTestJwt({ ...baseClaims, aud: 'wrong-aud' }, privateKey, 'k1'), {
      clientId: 'client-123',
      allowedEmail: 'user@example.com',
      getJwks
    }),
    /audience/
  );
  await assert.rejects(
    verifyGoogleIdToken(signTestJwt({ ...baseClaims, exp: Math.floor(Date.now() / 1000) - 10 }, privateKey, 'k1'), {
      clientId: 'client-123',
      allowedEmail: 'user@example.com',
      getJwks
    }),
    /expired/
  );
});

test('CORS, auth-config, and Google login Bearer session flow', async (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k2' };
  const { server } = createServer({
    token: 'tok',
    allowedRoots: [process.cwd()],
    allowedOrigins: ['https://zishaan1911.github.io'],
    googleClientId: 'cid-1',
    allowedEmail: 'me@example.com',
    getJwks: async () => [jwk]
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const preflight = await fetch(`${base}/api/state`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://zishaan1911.github.io',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://zishaan1911.github.io');
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

  const badOrigin = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(badOrigin.headers.get('access-control-allow-origin'), null);

  const authCfg = await (await fetch(`${base}/api/auth-config`)).json();
  assert.deepEqual(authCfg, { googleClientId: 'cid-1', googleEnabled: true });

  const credential = signTestJwt(
    {
      iss: 'https://accounts.google.com',
      aud: 'cid-1',
      exp: Math.floor(Date.now() / 1000) + 300,
      email: 'me@example.com',
      email_verified: true
    },
    privateKey,
    'k2'
  );
  const gLogin = await fetch(`${base}/api/login/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'airc' },
    body: JSON.stringify({ credential })
  });
  assert.equal(gLogin.status, 200);
  const { sessionToken } = await gLogin.json();
  assert.ok(sessionToken);

  const stateRes = await fetch(`${base}/api/state`, {
    headers: { Authorization: `Bearer ${sessionToken}` }
  });
  assert.equal(stateRes.status, 200);

  const logoRes = await fetch(`${base}/logo.svg`);
  assert.equal(logoRes.status, 200);
  assert.match(logoRes.headers.get('content-type'), /image\/svg\+xml/);

  const pngRes = await fetch(`${base}/logo.png`);
  assert.equal(pngRes.status, 200);
  assert.match(pngRes.headers.get('content-type'), /image\/png/);

  const badSess = await fetch(`${base}/api/sessions/bad..id/messages?target=claude`, {
    headers: { Authorization: `Bearer ${sessionToken}` }
  });
  assert.equal(badSess.status, 400);
});

test('antigravity getSessionMessages parses USER_EXPLICIT and PLANNER_RESPONSE', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airc-agy-'));
  const prev = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = tmpRoot;
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prev;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const logDir = path.join(tmpRoot, 'brain', 'test-conv', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>', created_at: 't1' }),
      JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'tool noise', created_at: 't2' }),
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'hi there', created_at: 't3' })
    ].join('\n')
  );

  const msgs = await getAntigravityMessages('test-conv');
  assert.deepEqual(msgs, [
    { role: 'user', text: 'hello', timestamp: 't1' },
    { role: 'assistant', text: 'hi there', timestamp: 't3' }
  ]);
});

test('parseAgyStreamLine parses init, step_update, and result events', () => {
  assert.deepEqual(parseAgyStreamLine('{"event":"init","conversation_id":"c1"}'), { conversationId: 'c1' });
  assert.deepEqual(
    parseAgyStreamLine('{"event":"step_update","step_update":{"conversation_id":"c1","text_delta":"Hi"}}'),
    { conversationId: 'c1', text: 'Hi' }
  );
  assert.deepEqual(
    parseAgyStreamLine('{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"Hi!"}}'),
    { conversationId: 'c1', response: 'Hi!', error: '' }
  );
  assert.deepEqual(
    parseAgyStreamLine('{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"bad model"}}'),
    { conversationId: null, response: '', error: 'bad model' }
  );
});
