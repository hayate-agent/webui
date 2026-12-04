import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

test('a missing session root is empty and discovered after it is created', async () => {
 const { SessionCatalog } = await import('../pi-adapter/catalog.mjs');
 const home = await mkdtemp(path.join(os.tmpdir(), 'pi-missing-root-'));
 try {
  const root = path.join(home, 'sessions');
  const catalog = new SessionCatalog([root]);
  await catalog.refresh();
  assert.equal(catalog.entries.size, 0);
  await mkdir(root);
  await writeFile(path.join(root, 'session.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'later', cwd: home }) + '\n');
  await catalog.refresh();
  assert.equal(catalog.entries.size, 1);
 } finally { await rm(home, { recursive: true, force: true }); }
});

test('missing roots do not prevent opening sessions in another configured root', async () => {
 const { SessionCatalog } = await import('../pi-adapter/catalog.mjs');
 const { NativeHistoryReader } = await import('../pi-adapter/native-history-reader.mjs');
 const home = await mkdtemp(path.join(os.tmpdir(), 'pi-mixed-roots-'));
 try {
  const root = path.join(home, 'sessions'), missing = path.join(home, 'missing');
  await mkdir(root);
  await writeFile(path.join(root, 'mixed.jsonl'), [
   { type: 'session', version: 3, id: 'mixed', cwd: home },
   { type: 'message', id: 'one', parentId: null, message: { role: 'user', content: 'hello' } },
  ].map(JSON.stringify).join('\n') + '\n');
  const catalog = new SessionCatalog([missing, root]);
  await catalog.refresh();
  const [session] = catalog.list();
  assert.ok(session);
  assert.ok(await catalog.verify(session.id));
  assert.ok(await catalog.snapshot(session.id));
  const reader = new NativeHistoryReader([missing, root]);
  assert.equal((await reader.entries('mixed', home)).length, 1);
  assert.equal((await reader.outlineEntries('mixed', home)).entries.length, 1);
 } finally { await rm(home, { recursive: true, force: true }); }
});

// A separate process isolates HOME: never inspect or modify the operator's sessions.
test('legacy configuration reads a live worker history from the standard session root', async () => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'pi-legacy-home-'));
 try {
  const root = path.join(home, '.pi', 'agent', 'sessions', 'project');
  await mkdir(root, { recursive: true });
  const file = path.join(root, 'session.jsonl');
  await writeFile(file, [
   { type: 'session', version: 3, id: 'legacy-live', cwd: home },
   { type: 'message', id: 'one', parentId: null, message: { role: 'user', content: 'hello' } },
  ].map(JSON.stringify).join('\n') + '\n');
  const script = `
   import { EventEmitter } from 'node:events';
   import { createPiService } from './pi-adapter/service.mjs';
   const home = process.env.HOME;
   class Fake extends EventEmitter {
    id = 'legacy-live'; cwd = home; dialogs = new Map();
    async ready() { return {sessionId: this.id}; }
    async snapshot() { return {entries: [], leafId: null, busy: false}; }
    async command(type, data) {
     if (type === 'get_state') return {isStreaming: false, isCompacting: false};
     if (type === 'get_entries' && data?.since === 'one') return {entries: [], leafId: 'one'};
     throw Error('unexpected or unbounded RPC');
    }
    async close() { this.emit('exit'); }
   }
   const service = await createPiService({directory: home, roots: [home], makeRpc: () => new Fake()});
   const origin = 'http://127.0.0.1:' + service.server.address().port;
   try {
    const created = await fetch(origin + '/api/pi/sessions', {method:'POST', headers:{origin, 'content-type':'application/json', 'x-hayate-webui':'1'}, body:JSON.stringify({cwd:home})});
    if (created.status !== 201) throw Error('creation: ' + created.status);
    const response = await fetch(origin + '/api/pi/sessions/legacy-live/snapshot?view=remote');
    if (response.status !== 200) throw Error('snapshot: ' + response.status);
   } finally { await service.stop(); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
 } finally { await rm(home, { recursive: true, force: true }); }
});
