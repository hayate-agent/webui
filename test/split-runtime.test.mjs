import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createDashboard } from '../server/server.mjs';
import { createFrontend } from '../server/frontend.mjs';

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return portOrigin(server);
};
const portOrigin = server => `http://127.0.0.1:${server.address().port}`;
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const wireRequest = (base, path, headers) => new Promise((resolve, reject) => {
  request(new URL(path, base), { headers }, res => { res.resume(); resolve(res); }).on('error', reject).end();
});

// Model the public reverse proxy as a separate listener: never rewrite Host,
// do not buffer SSE and forward WebSocket upgrades only to the API service.
test('split same-origin deployment serves assets only at the frontend and REST, SSE, WS only at the gateway', { timeout: 10000 }, async t => {
  const cookie = 'session=split-fixture';
  const backend = createServer((req, res) => {
    if (req.url === '/api/auth/login') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.origin, portOrigin(backend));
      assert.equal(req.headers['x-hayate-webui'], '1');
      req.resume();
      res.writeHead(200, { 'set-cookie': `${cookie}; Path=/; HttpOnly; SameSite=Lax` }); return res.end();
    }
    if (req.headers.cookie !== cookie) { res.writeHead(401); return res.end(); }
    if (req.url === '/api/preferences') return res.end('{"headerTitle":"  Split app  "}');
    if (req.url === '/api/auth') return res.end('{"authenticated":true}');
    if (req.url === '/api/workspace/events') {
      assert.equal(req.headers['last-event-id'], '3');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: 4\ndata: {"revision":4}\n\n'); // stays open; a buffering edge would time out
      return;
    }
    res.writeHead(404); res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  backend.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.cookie, cookie);
    assert.equal(req.headers.origin, portOrigin(backend));
    wss.handleUpgrade(req, socket, head, client => client.send('{"type":"changed","revision":4}'));
  });
  const upstream = await listen(backend);
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); wss.close(); await close(backend); });

  let apiURL, webURL;
  const edge = createServer((req, res) => {
    const base = req.url.startsWith('/api/') ? apiURL : webURL;
    const remote = request(new URL(req.url, base), { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    res.once('close', () => remote.destroy());
    remote.on('error', () => res.destroy()); req.pipe(remote);
  });
  edge.on('upgrade', (req, socket, head) => {
    const remote = request(new URL(req.url, apiURL), { headers: req.headers });
    remote.on('upgrade', (response, upstreamSocket, initial) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(response.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      if (initial.length) socket.write(initial);
      if (head.length) upstreamSocket.write(head);
      socket.once('close', () => upstreamSocket.destroy()); upstreamSocket.once('close', () => socket.destroy());
      socket.pipe(upstreamSocket).pipe(socket);
    });
    remote.on('error', () => socket.destroy()); remote.end();
  });
  const origin = await listen(edge), host = new URL(origin).host;
  t.after(() => close(edge));
  const gateway = await createDashboard({ origin, upstream, port: 0, mode: 'api-only', assets: '/does-not-exist' });
  t.after(() => gateway.stop());
  apiURL = portOrigin(gateway.server);
  const frontend = await createFrontend({ origin, gateway: apiURL, port: 0 });
  t.after(() => frontend.stop());
  webURL = portOrigin(frontend.server);

  assert.equal((await wireRequest(apiURL, '/', { host })).statusCode, 404);
  assert.equal((await wireRequest(apiURL, '/app-sandbox.html', { host })).statusCode, 404);
  assert.equal((await wireRequest(apiURL, '/healthz', { host })).statusCode, 204);
  assert.equal((await wireRequest(webURL, '/api/auth', { host })).statusCode, 404);
  assert.equal((await wireRequest(origin, '/', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).statusCode, 200);
  assert.equal((await fetch(origin + '/sw.js')).status, 200);
  assert.match((await fetch(origin + '/themes.css')).headers.get('content-type'), /^text\/css/);
  const sandbox = await fetch(origin + '/app-sandbox.html');
  assert.equal(sandbox.status, 200);
  assert.equal(sandbox.headers.get('x-frame-options'), null);
  assert.match(sandbox.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.equal((await fetch(origin + '/app-sandbox/frame.js', { headers: { 'sec-fetch-site': 'cross-site', origin: 'null' } })).headers.get('access-control-allow-origin'), '*');

  assert.equal((await fetch(origin + '/api/auth/login', { method: 'POST' })).status, 403);
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { origin, 'x-hayate-webui': '1' } });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /^session=split-fixture;/);
  const auth = await fetch(origin + '/api/auth', { headers: { cookie } });
  assert.deepEqual(await auth.json(), { authenticated: true });
  const manifest = await fetch(origin + '/manifest.webmanifest', { headers: { cookie } });
  assert.equal(manifest.headers.get('cache-control'), 'private, no-store');
  assert.equal((await manifest.json()).name, 'Split app');
  const event = await fetch(origin + '/api/workspace/events', { headers: { cookie, 'last-event-id': '3' }, signal: AbortSignal.timeout(3000) });
  assert.equal(event.headers.get('content-type'), 'text/event-stream');
  const stream = event.body.getReader();
  try { assert.match(Buffer.from((await stream.read()).value).toString(), /data: {"revision":4}/); } finally { await stream.cancel(); }
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/workspace/live', 'hayate.workspace.v1', { origin, headers: { cookie } });
  try {
    const [frame] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) });
    assert.deepEqual(JSON.parse(frame), { type: 'changed', revision: 4 });
  } finally { ws.terminate(); }
});
