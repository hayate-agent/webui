import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';

test('same async identity retries after definite capacity refusal without a second live writer', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-retry-')));
 const previous = process.env.PI_WEBUI_MAX_WORKERS; process.env.PI_WEBUI_MAX_WORKERS = '1';
 const workers = [];
 class Worker extends EventEmitter {
  constructor(opts) { super(); this.cwd = opts.cwd; this.id = 'worker-' + workers.length; workers.push(this); }
  async ready() {}
  async snapshot() { return { entries: [], leafId: null }; }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: opts => new Worker(opts) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = async body => (await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) })).json();
 const input = { async: true, idempotencyKey: '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f' };
 try {
  await post({});
  // Before refusing, the service tries to release an idle chat to make room; the answer may therefore arrive one poll later.
  let refused = await post(input);
  for (let i = 0; i < 10 && refused.status === 'starting'; i++) refused = await post(input);
  assert.equal(refused.status, 'failed'); assert.equal(refused.code, 'limit');
  assert.equal(workers.length, 1);
  await workers[0].close();
  let response = await post(input);
  for (let i = 0; i < 10 && response.status === 'starting'; i++) response = await post(input);
  assert.equal(response.status, 'ready'); assert.equal(response.id, 'worker-1'); assert.equal(workers.length, 2);
  assert.equal((await post(input)).id, 'worker-1'); assert.equal(workers.length, 2);
 } finally {
  await service.stop(); await rm(directory, { recursive: true, force: true });
  if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous;
 }
});
