import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { request } from 'node:http';
import { createDashboard } from '../server/server.mjs';

async function fixture(t) {
  const seen = [];
  const backend = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === '/api/auth') { res.setHeader('Content-Type', 'application/json'); res.end('{"required":false,"authenticated":true}'); }
    else if (req.url === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: {"chats":[]}\n\n'); }
    else { res.setHeader('Content-Type', 'application/json'); res.setHeader('Set-Cookie', '__Host-hayate_operator=fixture; Secure; HttpOnly; SameSite=Strict; Path=/'); res.end('{"ok":true}'); }
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
  t.after(async () => { await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); });
  return { origin, dashboard, backend, seen, backendOrigin: `http://127.0.0.1:${backend.address().port}` };
}

test('independent dashboard serves built assets, proxies fixed API and preserves secure cookie custody', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.origin)).status, 200); assert.equal((await fetch(f.origin + '/app.js')).status, 200);
  assert.equal((await fetch(f.origin + '/package.json')).status, 404);
  const response = await fetch(f.origin + '/api/state'); assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.equal(f.seen[0].headers.host, new URL(f.backendOrigin).host);
  assert.equal(f.seen[0].headers['x-forwarded-user'], undefined);
});

test('text answers are compressed for clients that accept it, never for those that do not, and decode to the same bytes', async t => {
  const { gunzipSync, brotliDecompressSync } = await import('node:zlib');
  const f = await fixture(t);
  const get = (path, encoding) => new Promise((resolve, reject) => { const r = request(f.origin + path, { headers: encoding ? { 'accept-encoding': encoding } : {} }, res => { const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(parts) })); }); r.on('error', reject); r.end(); });
  const plain = await get('/app.js');
  assert.equal(plain.headers['content-encoding'], undefined, 'no Accept-Encoding means plain bytes');
  const gz = await get('/app.js', 'gzip'); assert.equal(gz.headers['content-encoding'], 'gzip'); assert.match(gz.headers.vary, /Accept-Encoding/);
  assert.ok(gz.body.length < plain.body.length / 2, `gzip is smaller (${gz.body.length} < ${plain.body.length})`);
  assert.deepEqual(gunzipSync(gz.body), plain.body, 'gzip decodes to the identical bundle');
  const br = await get('/app.js', 'gzip, br'); assert.equal(br.headers['content-encoding'], 'br'); assert.deepEqual(brotliDecompressSync(br.body), plain.body);
  const json = await get('/api/state', 'gzip'); assert.equal(json.headers['content-encoding'], 'gzip', 'proxied JSON is compressed');
  assert.equal(f.seen.at(-1).headers['accept-encoding'], undefined, 'the agent API never receives Accept-Encoding');
  assert.equal((await get('/api/state')).headers['content-encoding'], undefined, 'proxied JSON stays plain without Accept-Encoding');
  const events = await new Promise(resolve => { const r = request(f.origin + '/api/events', { headers: { 'accept-encoding': 'gzip' } }, res => { resolve(res.headers); res.destroy(); }); r.end(); });
  assert.equal(events['content-encoding'], undefined, 'event streams are never compressed');
});

test('the browser tab icon, touch icon and manifest are served with their own types and the page links them', async t => {
  const f = await fixture(t);
  const types = { '/favicon.svg': 'image/svg+xml', '/favicon.ico': 'image/x-icon', '/apple-touch-icon.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/manifest.webmanifest': 'application/manifest+json' };
  for (const [path, type] of Object.entries(types)) {
    const response = await fetch(f.origin + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), new RegExp('^' + type.replace(/[+/.]/g, '\\$&')), path);
    assert.ok((await response.arrayBuffer()).byteLength > 100, `${path} is not empty`);
  }
  const png = Buffer.from(await (await fetch(f.origin + '/apple-touch-icon.png')).arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), 'PNG', 'the touch icon is a real PNG');
  const ico = Buffer.from(await (await fetch(f.origin + '/favicon.ico')).arrayBuffer());
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0], 'favicon.ico has the ICO header');
  const manifest = await (await fetch(f.origin + '/manifest.webmanifest')).json();
  assert.ok(manifest.icons.every(icon => types[icon.src]), 'every manifest icon is served');
  const page = await (await fetch(f.origin + '/')).text();
  for (const href of ['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png', '/manifest.webmanifest']) assert.ok(page.includes(`href="${href}"`), `the page links ${href}`);
});

test('cross-origin mutation and rebinding are refused before contacting backend', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.origin + '/api/chats', { method: 'POST', headers: { Origin: 'https://evil.example', 'X-Hayate-WebUI': '1' } })).status, 403);
  assert.equal((await fetch(f.origin + '/api/chats', { method: 'POST', headers: { Origin: f.origin } })).status, 403);
  const status = await new Promise((resolve, reject) => {
    const req = request(f.origin + '/api/state', { headers: { Host: 'evil.example' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); req.on('error', reject); req.end();
  });
  assert.equal(status, 403); assert.equal(f.seen.length, 0);
});

test('trusted proxy validates browser Origin before rewriting to configured API Origin', async t => {
  const f = await fixture(t);
  const response = await fetch(f.origin + '/api/chats', { method: 'POST', headers: { Origin: f.origin, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json', 'X-Forwarded-User': 'forged' }, body: '{}' });
  assert.equal(response.status, 200); assert.equal(f.seen[0].headers.origin, f.backendOrigin);
  assert.equal(f.seen[0].headers['x-forwarded-user'], undefined);
});

test('network HTTP dashboard and remote HTTP backend fail closed', async () => {
  await assert.rejects(createDashboard({ origin: 'http://dashboard.example', upstream: 'https://agent.example', host: '0.0.0.0' }), /TLS/);
  await assert.rejects(createDashboard({ origin: 'http://127.0.0.1:3210', upstream: 'http://remote.example' }), /HTTPS/);
});

test('shutdown closes an open SSE proxy rather than leaving unowned sockets', async t => {
  const f = await fixture(t);
  const response = await fetch(f.origin + '/api/events'); const reader = response.body.getReader(); await reader.read();
  await f.dashboard.stop(); await reader.cancel().catch(() => {});
});
