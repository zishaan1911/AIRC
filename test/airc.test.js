import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createApprovalQueue, createEventBus } from '../src/events.js';
import { checkCsrf, createRateLimiter, resolveSafePath, verifyToken } from '../src/security.js';
import { createServer } from '../src/server.js';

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
