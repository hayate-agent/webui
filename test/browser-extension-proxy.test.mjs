import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createDashboard } from '../server/server.mjs';

test('extension device HTTP and ticketed socket cross proxy without UI credentials', async () => {
  const extension = 'chrome-extension://abcdefghijklmnop';
  const seen = [];
  const backend = createServer((req, res) => {
    seen.push({ path: req.url, headers: req.headers, method: req.method });
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Set-Cookie', 'must-not-leak=1');
    res.writeHead(req.method === 'OPTIONS' ? 204 : 400); res.end();
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: protocols => protocols.has('hayate.browser.v1') ? 'hayate.browser.v1' : false });
  backend.on('upgrade', (req, socket, head) => {
    assert.equal(req.url, '/api/browser/v1/socket');
    assert.equal(req.headers.origin, extension);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.host, `127.0.0.1:${backend.address().port}`);
    assert.equal(req.headers['sec-websocket-protocol'], 'hayate.browser.v1,ticket.fixture');
    wss.handleUpgrade(req, socket, head, ws => ws.send('connected'));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
  let ws;
  try {
    const path = '/api/browser/v1/pairings/claim';
    const response = await fetch(origin + path, { method: 'OPTIONS', headers: { Origin: extension, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type, Authorization' } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), extension);
    assert.equal(response.headers.get('access-control-allow-headers'), 'Content-Type, Authorization');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(seen.at(-1).headers['access-control-request-method'], 'POST');
    for (const route of [path, '/api/browser/v1/tickets']) {
      const answer = await fetch(origin + route, { method: 'POST', headers: { Origin: extension, 'Content-Type': 'application/json', Authorization: 'Bearer fixture' }, body: '{}' });
      assert.equal(answer.status, 400);
      assert.equal(seen.at(-1).headers.origin, extension);
      assert.equal(seen.at(-1).headers.authorization, 'Bearer fixture');
      assert.equal(seen.at(-1).headers.cookie, undefined);
    }
    const native = await fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(native.status, 400);
    const count = seen.length;
    for (const headers of [{ Origin: 'https://evil.example' }, { Origin: extension, Cookie: 'session=secret' }]) {
      assert.equal((await fetch(origin + path, { method: 'POST', headers, body: '{}' })).status, 403);
    }
    assert.equal((await fetch(origin + '/api/browser/v1/approve', { method: 'POST', headers: { Origin: extension }, body: '{}' })).status, 403);
    const wrongHost = await new Promise((resolve, reject) => {
      const req = request(origin + path, { method: 'POST', headers: { Host: 'wrong.example', Origin: extension } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end('{}');
    });
    assert.equal(wrongHost, 403);
    assert.equal(seen.length, count);
    ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/browser/v1/socket', ['hayate.browser.v1', 'ticket.fixture'], { origin: extension });
    assert.equal(String((await once(ws, 'message'))[0]), 'connected');
    assert.equal(ws.protocol, 'hayate.browser.v1');
    for (const opts of [{ origin: 'https://evil.example' }, { origin: extension, headers: { Cookie: 'session=secret' } }]) {
      const bad = new WebSocket(origin.replace('http:', 'ws:') + '/api/browser/v1/socket', ['hayate.browser.v1', 'ticket.fixture'], opts);
      await new Promise((resolve, reject) => { bad.on('error', resolve); bad.on('open', () => { bad.terminate(); reject(Error('Refused client connected')); }); });
    }
  } finally {
    ws?.terminate(); await dashboard.stop();
    for (const client of wss.clients) client.terminate(); wss.close();
    backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
  }
});
