import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createDashboard } from '../server/server.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const originOf = server => `http://127.0.0.1:${server.address().port}`;

test('native OIDC is proxied without relaxing the browser callback or general mutation checks', async t => {
  const ok = 'org.example.hayate:/callback?code=fixture&state=login-state';
  const cookie = '__Host-hayate_oidc=fixture; Path=/; Secure; HttpOnly';
  let exchanges = 0;
  const backend = createServer((req, res) => {
    const path = new URL(req.url, originOf(backend));
    if (path.pathname.endsWith('/start')) { res.writeHead(302, { location: 'https://id.example/authorize', 'set-cookie': cookie }); return res.end(); }
    if (path.pathname.endsWith('/callback')) {
      const mode = path.searchParams.get('mode');
      const location = mode === 'web' ? '/?login=ok' : mode === 'refused' ? 'javascript:alert(1)?state=login-state' : ok;
      res.writeHead(302, { location, ...(mode !== 'web' && mode !== 'unmarked' ? { 'x-hayate-native-return': '1' } : {}), 'set-cookie': cookie }); return res.end();
    }
    if (path.pathname === '/api/auth/native/token') {
      exchanges++; assert.equal(req.method, 'POST'); assert.equal(req.headers.origin, undefined); assert.equal(req.headers.cookie, undefined);
      res.writeHead(200, { 'set-cookie': '__Host-hayate_operator=fixture; Path=/; Secure; HttpOnly' }); return res.end();
    }
    res.writeHead(404); res.end();
  });
  await listen(backend);
  t.after(() => new Promise(resolve => backend.close(resolve)));
  const edge = await createDashboard({ origin: 'http://localhost:3210', upstream: originOf(backend), port: 0, mode: 'api-only' });
  t.after(() => edge.stop());
  const call = (path, method, headers = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(path, originOf(edge.server)), { method, headers: { host: 'localhost:3210', ...headers } }, res => {
      const data = []; res.on('data', chunk => data.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(data).toString() }));
    });
    req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
  });
  const start = await call('/api/auth/native/start?state=login-state');
  assert.equal(start.status, 302); assert.equal(start.headers.location, 'https://id.example/authorize');
  assert.deepEqual(start.headers['set-cookie'], [cookie]);
  const callback = await call('/api/auth/oidc/callback?mode=native', 'GET', { 'sec-fetch-site': 'cross-site' });
  assert.equal(callback.status, 302); assert.equal(callback.headers.location, ok);
  assert.equal(callback.headers['x-hayate-native-return'], '1'); assert.equal(callback.headers['referrer-policy'], 'no-referrer');
  assert.deepEqual(callback.headers['set-cookie'], [cookie]);
  const web = await call('/api/auth/oidc/callback?mode=web', 'GET', { 'sec-fetch-site': 'cross-site' });
  assert.equal(web.status, 200); assert.match(web.body, /url=\/\?login=ok/); assert.equal(web.headers.location, undefined);
  const unmarked = await call('/api/auth/oidc/callback?mode=unmarked');
  assert.equal(unmarked.status, 200); assert.doesNotMatch(unmarked.body, /org\.example/);
  const refused = await call('/api/auth/oidc/callback?mode=refused');
  assert.equal(refused.status, 502); assert.equal(refused.headers.location, undefined);
  const json = { 'content-type': 'application/json' };
  assert.equal((await call('/api/auth/native/token', 'POST', { ...json, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/auth/native/token', 'POST', { ...json, cookie })).status, 403);
  assert.equal((await call('/api/auth/native/token', 'POST', { ...json, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call('/api/auth/native/token', 'POST')).status, 403);
  assert.equal((await call('/api/auth/native/token?q=1', 'POST', json)).status, 403);
  assert.equal((await call('/api/auth/logout', 'POST', json)).status, 403);
  const token = await call('/api/auth/native/token', 'POST', json);
  assert.equal(token.status, 200); assert.match(token.headers['set-cookie'][0], /^__Host-hayate_operator=/);
  assert.equal(exchanges, 1);
});
