import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, utimes, realpath, symlink, rename } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPiService } from '../pi-adapter/service.mjs';

// A saved PI session (no PI process has it open) is continued by ONE PI process that opens exactly that file.
async function setup(t, { age = 60_000, makeRpc } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'resume-')), sessions = path.join(root, 'sessions', 'p'), nativeId = '019f0000-aaaa-7bbb-8ccc-000000000009';
  await mkdir(sessions, { recursive: true });
  const file = path.join(sessions, `2026-12-01T10-00-00-000Z_${nativeId}.jsonl`);
  await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: root }) + '\n');
  const old = new Date(Date.now() - age); await utimes(file, old, old);
  const spawned = [];
  class Fake extends EventEmitter {
    constructor(options) { super(); this.options = options; this.cwd = options.cwd; this.id = options.resume ? nativeId : 'other'; this.dialogs = new Map(); spawned.push(options); }
    async ready() { return { sessionId: this.id }; }
    async snapshot() { return { entries: [], leafId: null, busy: false, sessionFile: file, dialogs: [] }; }
    async command(type) { return type === 'get_entries' ? { entries: [], leafId: 'm1' } : {}; }
    async close() { this.closed = true; this.emit('exit'); }
  }
  const service = await createPiService({ directory: root, roots: [root], sessionRoots: [path.join(root, 'sessions')], makeRpc: makeRpc ?? (options => new Fake(options)) });
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = (route, headers = {}, body = { acknowledged: true }) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1', ...headers }, body: JSON.stringify(body) });
  const get = route => fetch(origin + route, { headers: { origin } }).then(r => r.json());
  t.after(async () => { await service.stop(); await rm(root, { recursive: true, force: true }); });
  const saved = (await get('/api/pi/sessions')).sessions.find(item => item.nativeId === nativeId);
  return { service, post, get, saved, spawned, file, nativeId, root };
}

test('a saved session is continued: PI opens exactly its file, the live session takes its place in the list', async t => {
  const { post, get, saved, spawned, file, nativeId } = await setup(t);
  assert.equal(saved.readOnly, true);
  const response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).id, nativeId, 'the live session keeps the native id');
  assert.equal(spawned.length, 1); assert.equal(spawned[0].resume, await realpath(file), 'PI is told to open this very file (canonical path)');
  const list = (await get('/api/pi/sessions')).sessions.filter(item => item.nativeId === nativeId || item.id === nativeId);
  assert.equal(list.length, 1, 'the saved entry is replaced by the live one, not listed twice'); assert.notEqual(list[0].readOnly, true);
  // Asking again continues nothing new.
  const again = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(spawned.length, 1, 'no second PI for the same session'); assert.equal((await again.json()).id, nativeId);
});

test('a resumed large session loads without fetching entries through RPC', async t => {
  const { post, get, saved, file, nativeId, root } = await setup(t);
  const header = { type: 'session', version: 3, id: nativeId, cwd: root };
  const message = { type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'x'.repeat(17 * 1024 * 1024), timestamp: Date.now() } };
  await writeFile(file, JSON.stringify(header) + '\n' + JSON.stringify(message) + '\n');
  const old = new Date(Date.now() - 60000); await utimes(file, old, old);
  assert.equal((await post(`/api/pi/sessions/${saved.id}/resume`)).status, 201);
  const page = await get(`/api/pi/sessions/${nativeId}?view=remote`);
  assert.equal(page.readOnly, false);
  assert.equal(page.messages.length, 1);
  assert.equal((await get('/api/pi/sessions')).sessions.find(item => item.id === nativeId).connected, true);
});

test('a resumed session shows the active RPC branch, not the last stored branch', async t => {
  const nativeId = '019f0000-aaaa-7bbb-8ccc-000000000009';
  const { post, get, saved, file, root } = await setup(t, { makeRpc: options => {
    const fake = new EventEmitter();
    Object.assign(fake, { cwd: options.cwd, id: nativeId, dialogs: new Map(), ready: async () => ({ sessionId: nativeId }),
      command: async (type, data) => type === 'get_entries' ? { entries: [], leafId: 'm1' } : {}, close: async () => fake.emit('exit') });
    return fake;
  } });
  const header = { type: 'session', version: 3, id: nativeId, cwd: root };
  const entry = (id, parentId, text) => ({ type: 'message', id, parentId, timestamp: new Date().toISOString(), message: { role: 'user', content: text, timestamp: Date.now() } });
  await writeFile(file, [header, entry('m1', null, 'active'), entry('m2', 'm1', 'other branch')].map(JSON.stringify).join('\n') + '\n');
  const old = new Date(Date.now() - 60000); await utimes(file, old, old);
  assert.equal((await post(`/api/pi/sessions/${saved.id}/resume`)).status, 201);
  const page = await get(`/api/pi/sessions/${nativeId}?view=remote`);
  assert.deepEqual(page.messages.map(message => message.id), ['m1']);
});

test('overlapping resumes of one session start exactly ONE PI', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const spawned = [];
  t.after(() => release());   // a failing assertion must not leave a PI waiting forever
  const { post, saved, nativeId } = await setup(t, { makeRpc: options => { const fake = new EventEmitter(); spawned.push(options); Object.assign(fake, { cwd: options.cwd, id: nativeId, ready: async () => { await gate; return {}; }, snapshot: async () => ({ entries: [] }), command: async () => ({}), close: async () => fake.emit('exit') }); return fake; } });
  const first = post(`/api/pi/sessions/${saved.id}/resume`);
  await new Promise(resolve => setTimeout(resolve, 150));          // the first one is inside ready()
  const second = await Promise.race([post(`/api/pi/sessions/${saved.id}/resume`), new Promise(resolve => setTimeout(() => resolve({ status: 'no answer: a second PI is waiting', json: async () => ({}) }), 1500))]);
  assert.equal(second.status, 409); assert.equal((await second.json()).code, 'busy', 'the second request is told it is being continued');
  release(); assert.equal((await first).status, 201);
  const third = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal((await third.json()).id, nativeId, 'afterwards the same live session is returned');
  assert.equal(spawned.length, 1, 'one PI for the session');
});

test('a session that was written to a moment ago is refused (a terminal PI may have it open)', async t => {
  const { post, saved, spawned } = await setup(t, { age: 1000 });
  const response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 409); assert.match((await response.json()).error, /moment ago/); assert.equal(spawned.length, 0);
});

test('without the operator\'s confirmation nothing is started: PI does not lock its files, a terminal PI cannot be detected', async t => {
  const { post, saved, spawned } = await setup(t);
  for (const body of [{}, { acknowledged: false }, { acknowledged: 'yes' }]) { const response = await post(`/api/pi/sessions/${saved.id}/resume`, {}, body); assert.equal(response.status, 409); assert.equal((await response.json()).code, 'needs-confirmation'); }
  assert.equal(spawned.length, 0);
});

test('a write AFTER the session was listed still counts: the file is checked again when resume is asked', async t => {
  const { post, saved, spawned, file } = await setup(t);        // listed as written a minute ago
  await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: saved.nativeId, cwd: saved.cwd }) + '\n' + JSON.stringify({ type: 'custom' }) + '\n');   // a terminal PI writes now
  const response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 409); assert.equal((await response.json()).code, 'recently-written'); assert.equal(spawned.length, 0);
});

test('a file swapped after the listing is refused: a symlink to a file outside the roots, or another session in its place', async t => {
  const { post, saved, spawned, file, root, nativeId } = await setup(t);
  const outside = path.join(root, 'outside.jsonl'); await writeFile(outside, JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: root }) + '\n');
  await rm(file); await symlink(outside, file);
  let response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 404, 'a symlink in place of the session file'); assert.equal(spawned.length, 0, 'PI is never started on it');
  await rm(file); await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: nativeId.slice(0, -1) + '8', cwd: root }) + '\n');
  const old = new Date(Date.now() - 60000); await utimes(file, old, old);
  response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 404, 'another session in its place'); assert.equal(spawned.length, 0);
});

test('a PI that opens a different session is closed and nothing is registered', async t => {
  let made;
  const { post, saved, get, nativeId } = await setup(t, { makeRpc: options => { made = new EventEmitter(); Object.assign(made, { cwd: options.cwd, id: 'wrong', ready: async () => ({}), snapshot: async () => ({ entries: [] }), command: async () => ({}), close: async () => { made.closed = true; made.emit('exit'); } }); return made; } });
  const response = await post(`/api/pi/sessions/${saved.id}/resume`);
  assert.equal(response.status, 502); assert.equal(made.closed, true, 'the wrong process is closed');
  assert.ok((await get('/api/pi/sessions')).sessions.some(item => item.id === saved.id && item.readOnly), 'the saved session is still listed as saved');
  assert.ok(!(await get('/api/pi/sessions')).sessions.some(item => item.id === 'wrong' || item.id === nativeId && !item.readOnly));
});

test('resume needs the same-origin header and only works for saved sessions', async t => {
  const { post, saved, nativeId } = await setup(t);
  assert.equal((await post(`/api/pi/sessions/${saved.id}/resume`, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await post(`/api/pi/sessions/${nativeId}/resume`)).status, 409, 'a live id cannot be "resumed"');
  assert.equal((await post('/api/pi/sessions/disk_00000000000000000000000000000000/resume')).status, 404);
});

test('the continued session keeps the NAME it had as a saved one', async t => {
  const named = { type: 'session_info', id: 'n1', parentId: null, timestamp: '2026-12-01T10:00:01.000Z', name: 'My named work' };
  const { post, get, saved, nativeId, file } = await setup(t, { age: 60_000 });
  const { appendFile, utimes: touch } = await import('node:fs/promises');
  await appendFile(file, JSON.stringify(named) + '\n'); const old = new Date(Date.now() - 60_000); await touch(file, old, old);
  const renamed = (await get('/api/pi/sessions')).sessions.find(item => item.nativeId === nativeId);
  assert.equal(renamed.name, 'My named work', 'the saved session carries its name');
  const response = await post(`/api/pi/sessions/${renamed.id}/resume`); assert.equal(response.status, 201);
  const live = (await get('/api/pi/sessions')).sessions.find(item => item.id === nativeId);
  assert.equal(live.name, 'My named work', 'the live session keeps it (not "PI · browser session")');
});
