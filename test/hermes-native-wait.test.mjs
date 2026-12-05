import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForNativeApi } from '../hermes-adapter/main.mjs';

const transport = () => Error('Native transport lost; delivery may be unknown');
const clock = () => { let t = 0; return { now: () => t, sleep: async ms => { t += ms; } }; };

test('connector waits for a native API that only appears after the gateway restart', async () => {
 let calls = 0; const logs = [];
 const api = { async json(method, route) { assert.equal(method, 'GET'); assert.equal(route, '/v1/capabilities'); if (++calls < 4) throw transport(); return { features: { ok: true } }; } };
 const result = await waitForNativeApi(api, { ...clock(), log: m => logs.push(m) });
 assert.deepEqual(result, { features: { ok: true } }); assert.equal(calls, 4); assert.equal(logs.length, 1);
});

test('an HTTP refusal (wrong key) fails at once instead of waiting', async () => {
 let calls = 0;
 const api = { async json() { calls++; throw Object.assign(Error('Native request refused'), { status: 401 }); } };
 await assert.rejects(waitForNativeApi(api, { ...clock(), log: () => {} }), /refused/); assert.equal(calls, 1);
});

test('waiting is bounded', async () => {
 const api = { async json() { throw transport(); } };
 await assert.rejects(waitForNativeApi(api, { ...clock(), maxWaitMs: 60000, log: () => {} }), /did not become reachable/);
});

test('waiting is cancellable', async () => {
 const api = { async json() { throw transport(); } };
 const controller = new AbortController();
 const pending = waitForNativeApi(api, { signal: controller.signal, log: () => {} });
 setTimeout(() => controller.abort(Error('stop')), 20);
 await assert.rejects(pending, /stop/);
});

test('a service stop while waiting for the native API releases connector.lock', async t => {
 const { mkdtemp, writeFile, chmod, access, rm, mkdir } = await import('node:fs/promises');
 const { EventEmitter } = await import('node:events');
 const os = await import('node:os'); const path = await import('node:path'); const net = await import('node:net');
 const { main } = await import('../hermes-adapter/main.mjs');
 const root = await mkdtemp(path.join(os.tmpdir(), 'hermes-wait-')); t.after(() => rm(root, { recursive: true, force: true }));
 // A port nobody listens on: the gateway has not restarted yet.
 const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
 const keyFile = path.join(root, '.env'); await writeFile(keyFile, 'API_SERVER_KEY=fixture_only_key_0123456789\n'); await chmod(keyFile, 0o600);
 const directory = path.join(root, 'state'); await mkdir(directory, { mode: 0o700 });
 const config = path.join(root, 'config.json');
 await writeFile(config, JSON.stringify({ endpoint: 'https://dash.example.org', directory, transport: 'native-runs', nativeUrl: `http://127.0.0.1:${port}/p/test`, nativeKeyFile: keyFile }));
 const signals = new EventEmitter();
 const started = main(['start', config], { signals });
 const lock = path.join(directory, 'connector.lock');
 for (let i = 0; i < 100; i++) { try { await access(lock); break; } catch { await new Promise(r => setTimeout(r, 10)); } }
 await access(lock);
 signals.emit('SIGTERM');
 await started;
 await assert.rejects(access(lock), /ENOENT/);
 assert.equal(signals.listenerCount('SIGTERM'), 0); assert.equal(signals.listenerCount('SIGINT'), 0);
});

test('a stop during an in-flight probe that never answers releases connector.lock promptly', async t => {
 const { mkdtemp, writeFile, chmod, access, rm, mkdir } = await import('node:fs/promises');
 const { EventEmitter } = await import('node:events');
 const os = await import('node:os'); const path = await import('node:path'); const http = await import('node:http');
 const { main } = await import('../hermes-adapter/main.mjs');
 const root = await mkdtemp(path.join(os.tmpdir(), 'hermes-hang-')); t.after(() => rm(root, { recursive: true, force: true }));
 let probed; const hit = new Promise(resolve => { probed = resolve; });
 const server = http.createServer(() => probed()); // accepts, never answers
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
 const keyFile = path.join(root, '.env'); await writeFile(keyFile, 'API_SERVER_KEY=fixture_only_key_0123456789\n'); await chmod(keyFile, 0o600);
 const directory = path.join(root, 'state'); await mkdir(directory, { mode: 0o700 });
 const config = path.join(root, 'config.json');
 await writeFile(config, JSON.stringify({ endpoint: 'https://dash.example.org', directory, transport: 'native-runs', nativeUrl: `http://127.0.0.1:${server.address().port}/p/test`, nativeKeyFile: keyFile }));
 const signals = new EventEmitter();
 const started = main(['start', config], { signals });
 await hit;
 const before = Date.now(); signals.emit('SIGTERM'); await started;
 assert.ok(Date.now() - before < 5000, 'stop does not wait for the 20 s request timeout');
 await assert.rejects(access(path.join(directory, 'connector.lock')), /ENOENT/);
});

test('a stop while service initialization is in flight (second probe never answers) releases connector.lock promptly', async t => {
 const { mkdtemp, writeFile, chmod, access, rm, mkdir } = await import('node:fs/promises');
 const { EventEmitter } = await import('node:events');
 const os = await import('node:os'); const path = await import('node:path'); const http = await import('node:http');
 const { main } = await import('../hermes-adapter/main.mjs');
 const root = await mkdtemp(path.join(os.tmpdir(), 'hermes-init-')); t.after(() => rm(root, { recursive: true, force: true }));
 let probes = 0, second; const hit = new Promise(resolve => { second = resolve; });
 const server = http.createServer((req, res) => { if (++probes === 1) { res.setHeader('content-type', 'application/json'); res.end('{"features":{}}'); } else second(); });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
 const keyFile = path.join(root, '.env'); await writeFile(keyFile, 'API_SERVER_KEY=fixture_only_key_0123456789\n'); await chmod(keyFile, 0o600);
 const directory = path.join(root, 'state'); await mkdir(directory, { mode: 0o700 });
 const config = path.join(root, 'config.json');
 await writeFile(config, JSON.stringify({ endpoint: 'https://dash.example.org', directory, transport: 'native-runs', nativeUrl: `http://127.0.0.1:${server.address().port}/p/test`, nativeKeyFile: keyFile }));
 const signals = new EventEmitter();
 const started = main(['start', config], { signals });
 await hit;
 const before = Date.now(); signals.emit('SIGTERM'); await started;
 assert.ok(Date.now() - before < 5000, 'stop does not wait for the 20 s request timeout');
 await assert.rejects(access(path.join(directory, 'connector.lock')), /ENOENT/);
});
