import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';

test('live RPC titles use saved names and session name events without rewriting history', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pi-names-'));
 const file = path.join(directory, 'history.jsonl');
 const header = JSON.stringify({ type: 'session', version: 3, id: 'named', cwd: directory }) + '\n';
 let worker;
 class Fake extends EventEmitter {
  id = 'named'; cwd = directory;
  async ready() {}
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: () => (worker = new Fake()) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const list = async () => (await (await fetch(origin + '/api/pi/sessions')).json()).sessions;
 try {
  const created = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: directory }) });
  assert.equal(created.status, 201);
  assert.equal((await list())[0].name, 'PI · browser session', 'unnamed workers keep the fallback');
  const native = header + JSON.stringify({ type: 'session_info', id: 'n', parentId: null, name: 'WebUI Development' }) + '\n';
  await writeFile(file, native);
  assert.equal((await list())[0].name, 'WebUI Development');
  worker.emit('event', { type: 'session_info_changed', name: 'Current native title' });
  assert.equal((await list())[0].name, 'Current native title', 'live rename is not masked by the older disk title');
  worker.emit('event', { type: 'session_info_changed', sessionName: 'Alternative event title' });
  assert.equal((await list())[0].name, 'Alternative event title');
  assert.equal(await readFile(file, 'utf8'), native, 'listing never changes session records');
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});
