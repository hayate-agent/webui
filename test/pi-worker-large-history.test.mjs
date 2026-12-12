import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, open, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionCatalog } from '../pi-adapter/catalog.mjs';
import { createPiService } from '../pi-adapter/service.mjs';

test('live worker history larger than catalog full-open limit preserves active branch', { timeout: 60000 }, async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-large-worker-'));
 const root = path.join(dir, 'sessions'); await mkdir(root);
 const file = path.join(root, 'session.jsonl');
 const handle = await open(file, 'w');
 try {
  const line = value => JSON.stringify(value) + '\n';
  await handle.writeFile(line({ type: 'session', version: 3, id: 'large-worker', cwd: dir }));
  // Valid blank JSONL lines exercise the real 256 MiB threshold without retaining large bodies in the test.
  const padding = Buffer.from((' '.repeat(4095) + '\n').repeat(256));
  for (let i = 0; i < 257; i++) await handle.writeFile(padding);
  await handle.writeFile([
   { type: 'message', id: 'root', parentId: null, message: { role: 'user', content: 'root' } },
   { type: 'message', id: 'active', parentId: 'root', message: { role: 'assistant', content: 'active branch' } },
   { type: 'message', id: 'other', parentId: 'root', message: { role: 'assistant', content: 'inactive branch' } },
  ].map(line).join(''));
 } finally { await handle.close(); }
 class Fake extends EventEmitter {
  id = 'large-worker'; cwd = dir; dialogs = new Map();
  async ready() { return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type, data) {
   if (type === 'get_state') return { isStreaming: false, isCompacting: false, sessionFile: file };
   if (type === 'get_entries' && data?.since === 'other') return { entries: [], leafId: 'active' };
   throw Error('unexpected RPC');
  }
  async close() { this.emit('exit'); }
 }
 const worker = new Fake();
 let service;
 try {
  const catalog = new SessionCatalog([root]); await catalog.refresh();
  await assert.rejects(catalog.snapshot(catalog.list()[0].id), /too large/);
  service = await createPiService({ directory: dir, roots: [dir], sessionRoots: [root], makeRpc: () => worker });
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const created = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: dir }) });
  assert.equal(created.status, 201);
  const response = await fetch(origin + '/api/pi/sessions/large-worker/snapshot?view=remote');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).messages.map(message => message.id), ['root', 'active']);
  const outline = await fetch(origin + '/api/pi/sessions/large-worker/outline');
  assert.equal(outline.status, 200);
  assert.deepEqual((await outline.json()).marks.map(mark => mark.id), ['root']);
  const around = await fetch(origin + '/api/pi/sessions/large-worker/around?message=active');
  assert.equal(around.status, 200);
  assert.deepEqual((await around.json()).messages.map(message => message.id), ['root', 'active']);
  worker.closed = true;
  const offline = await fetch(origin + '/api/pi/sessions/large-worker?view=remote');
  assert.equal(offline.status, 200);
  const fallback = await offline.json();
  assert.equal(fallback.readOnly, true);
  assert.equal(fallback.stale, true);
  assert.deepEqual(fallback.messages.map(message => message.id), ['root', 'other'], 'fallback uses the last persisted branch, not unverified live state');
 } finally { if (service) await service.stop(); await rm(dir, { recursive: true, force: true }); }
});
