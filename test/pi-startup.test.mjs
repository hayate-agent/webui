import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';

const key = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
async function fixture(makeRpc) {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-async-')));
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: opts => makeRpc(opts) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 return { directory, service, async post(body, route = '/api/pi/sessions') {
  const response = await fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
 }, async close() { await service.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test('slow native startup acknowledges immediately; polling admits one owner and captures once', async () => {
 let release, launches = 0, snapshots = 0;
 const gate = new Promise(resolve => { release = resolve; });
 class Slow extends EventEmitter {
  constructor(opts) { super(); this.cwd = opts.cwd; this.id = 'created'; launches++; }
  async ready() { await gate; }
  async snapshot() { snapshots++; return { entries: [], leafId: null }; }
  async close() { this.emit('exit'); }
 }
 const f = await fixture(opts => new Slow(opts));
 try {
  const input = { cwd: f.directory, idempotencyKey: key, async: true };
  // If HTTP still waits for readiness, this rejects instead of hiding a hang.
  const response = await Promise.race([f.post(input), new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('HTTP waited for native startup')), 1500); timer.unref(); })]);
  assert.equal(response.status, 202); assert.equal(response.data.status, 'starting');
  const repeated = await Promise.all(Array.from({ length: 10 }, () => f.post(input)));
  assert.ok(repeated.every(r => r.status === 202)); assert.equal(launches, 1);
  assert.equal((await f.post({ ...input, cwd: '/' })).status, 409, 'same key cannot select another folder');
  release();
  let ready;
  for (let i = 0; i < 10; i++) { ready = await f.post(input); if (ready.data.status === 'ready') break; }
  assert.equal(ready.data.id, 'created'); assert.equal(ready.data.status, 'ready');
  assert.equal(snapshots, 1); assert.equal(launches, 1);
 } finally { release(); await f.close(); }
});

test('failed startup is reported by status, not generic state conflict or leaked native text', async () => {
 class Broken extends EventEmitter { async ready() { throw Error('private-native-text'); } async close() { this.emit('exit'); } }
 const f = await fixture(() => new Broken());
 try {
  const input = { async: true, idempotencyKey: key };
  let response = await f.post(input);
  for (let i = 0; i < 10 && response.data.status === 'starting'; i++) response = await f.post(input);
  assert.equal(response.status, 200); assert.equal(response.data.status, 'failed');
  assert.equal(response.data.code, 'startup-failed'); assert.ok(!JSON.stringify(response).includes('private-native-text'));
 } finally { await f.close(); }
});

test('asynchronous model previews return promptly and share one runtime across polls', async () => {
 let release, launches = 0;
 const gate = new Promise(resolve => { release = resolve; });
 class Preview extends EventEmitter {
  async command(type) { await gate; return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' } : { models: [{ provider: 'p', id: 'm' }] }; }
  async close() { this.emit('exit'); }
 }
 const f = await fixture(() => { launches++; return new Preview(); });
 try {
  const poll = () => f.post({ async: true }, '/api/pi/new-chat-models');
  assert.equal((await poll()).status, 202);
  for (let i = 0; i < 10; i++) assert.equal((await poll()).data.status, 'starting');
  assert.equal(launches, 1); release();
  let ready;
  for (let i = 0; i < 10; i++) { ready = await poll(); if (ready.data.status === 'ready') break; }
  assert.equal(ready.data.current.model, 'p/m');
  await poll(); assert.equal(launches, 1, 'settled preview remains cached');
 } finally { release(); await f.close(); }
});


test('an ambiguous native owner remains reserved; late reconnection completes the same startup', { timeout: 10000 }, async t => {
 let worker, launches = 0;
 const startup = new EventEmitter();
 class Unknown extends EventEmitter {
  persistent = true; mayOwnNative = true; closed = false; id = 'starting_owner';
  constructor(opts) { super(); this.cwd = opts.cwd; launches++; }
  async ready() { throw Error('ack lost'); }
  scheduleReconnect() { startup.emit('retry-scheduled'); }
  detach() {}
 }
 const f = await fixture(opts => worker = new Unknown(opts));
 try {
  const input = { async: true, idempotencyKey: key };
  // Wait for the native boundary, not a fixed number of fast HTTP round trips.
  const reconnect = once(startup, 'retry-scheduled', { signal: t.signal });
  const [accepted] = await Promise.all([f.post(input), reconnect]);
  assert.equal(accepted.data.status, 'starting');
  let response = await f.post(input);
  assert.equal(response.data.status, 'unavailable');
  assert.equal((await f.post(input)).data.code, 'owner-unavailable'); assert.equal(launches, 1);
  worker.id = 'native-owner'; worker.starting = false; worker.closed = false;
  worker.emit('event', { type: 'session_info_changed' });
  response = await f.post(input);
  assert.equal(response.data.status, 'ready'); assert.equal(response.data.id, 'native-owner'); assert.equal(launches, 1);
 } finally { await f.close(); }
});


test('capacity pressure never evicts an ambiguous startup identity', async () => {
 const previous = process.env.PI_WEBUI_MAX_WORKERS; process.env.PI_WEBUI_MAX_WORKERS = '300';
 let launches = 0;
 class Unknown extends EventEmitter {
  persistent = true; mayOwnNative = true; id = 'starting_owner';
  constructor(opts) { super(); this.cwd = opts.cwd; this.n = ++launches; if (this.n > 1) this.id = 'ready-' + this.n; }
  async ready() { if (this.n === 1) throw Error('ack lost'); }
  async snapshot() { return { entries: [], leafId: null }; }
  scheduleReconnect() {}
  detach() {}
 }
 const f = await fixture(opts => new Unknown(opts));
 try {
  const original = { async: true, idempotencyKey: key };
  let response = await f.post(original);
  while (response.data.status === 'starting') response = await f.post(original);
  assert.equal(response.data.status, 'unavailable');
  for (let i = 0; i < 260; i++) {
   const input = { async: true, idempotencyKey: '00000000-0000-4000-8000-' + String(i).padStart(12, '0') };
   let next = await f.post(input);
   for (let n = 0; n < 10 && next.data.status === 'starting'; n++) next = await f.post(input);
  }
  const before = launches;
  response = await f.post(original);
  assert.equal(response.data.status, 'unavailable'); assert.equal(launches, before);
  assert.ok(launches <= 256, 'full registry refuses rather than forgetting live identities');
 } finally {
  await f.close();
  if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous;
 }
});
