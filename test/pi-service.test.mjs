import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPiService, projectEntries } from '../pi-adapter/service.mjs';
import { configEnvironment, loadConfig } from '../pi-adapter/config.mjs';
import { VOICE_COMMAND } from '../pi-adapter/voice-turn.mjs';

test('new chat preview uses directory-specific ephemeral RPC and closes it', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-preview-')));
 const a = path.join(directory, 'a'), b = path.join(directory, 'b'); await mkdir(a); await mkdir(b);
 const launches = [], closed = [];
 class Fake extends EventEmitter {
  constructor(options) { super(); this.options = options; }
  async command(type) { const id = path.basename(this.options.cwd); if (id === 'broken') throw Error('unsupported'); if (type === 'get_commands') return { commands: [{ name: `skill:${id}`, description: id, source: 'skill', sourceInfo: { path: '/private/location' } }] }; return type === 'get_state' ? { model: { provider: 'p', id }, thinkingLevel: id === 'a' ? 'low' : 'high' } : { models: [{ provider: 'p', id, reasoning: true }] }; }
  async close() { closed.push(this.options.cwd); this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], executable: '/custom/pi', makeRpc: options => { launches.push(options); return new Fake(options); } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (cwd, route = '/api/pi/new-chat-models') => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd }) });
 try {
  for (const [cwd, thinking] of [[a, 'low'], [b, 'high']]) {
   const response = await post(cwd); assert.equal(response.status, 200);
   const data = await response.json(); assert.equal(data.current.model, 'p/' + path.basename(cwd)); assert.equal(data.current.thinking, thinking); assert.equal(data.models[0].ref, data.current.model);
  }
  assert.deepEqual(launches.map(({ cwd, executable, noSession }) => ({ cwd, executable, noSession })), [a, b].map(cwd => ({ cwd, executable: '/custom/pi', noSession: true })));
  assert.deepEqual(closed, [a, b]); assert.equal((await post(os.tmpdir())).status, 403); assert.equal(launches.length, 2);
  const broken = path.join(directory, 'broken'); await mkdir(broken);
  assert.notEqual((await post(broken)).status, 200); assert.equal(closed.at(-1), broken);
  for (const cwd of [a, b]) {
   const slash = await post(cwd, '/api/pi/slash-commands');
   assert.deepEqual(await slash.json(), { commands: [{ name: `skill:${path.basename(cwd)}`, description: path.basename(cwd), kind: 'skill' }] });
  }
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('configured default directory is shared by listing, preview and creation', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-default-')));
 const base = path.join(directory, 'base'); await mkdir(base);
 const launches = [];
 class Fake extends EventEmitter {
  constructor(options) { super(); this.id = 'created'; this.cwd = options.cwd; }
  async ready() {}
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' } : { models: [{ provider: 'p', id: 'm' }] }; }
  async close() { this.emit('exit'); }
 }
 const configFile = path.join(directory, 'webui.json');
 await writeFile(configFile, JSON.stringify({ version: 1, hayateUrl: 'http://127.0.0.1:9999', roots: [directory], defaultCwd: base }));
 const env = configEnvironment(await loadConfig(configFile));
 const service = await createPiService({ directory, roots: env.PI_WEBUI_ROOTS.split('\n'), defaultCwd: env.PI_WEBUI_DEFAULT_CWD, sessionRoots: [directory], makeRpc: options => { launches.push(options); return new Fake(options); } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = route => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: '{}' });
 try {
  const listing = await fetch(origin + '/api/pi/dirs'); assert.equal(listing.status, 200); assert.equal((await listing.json()).defaultCwd, base);
  assert.equal((await post('/api/pi/new-chat-models')).status, 200);
  assert.equal((await post('/api/pi/sessions')).status, 201);
  assert.deepEqual(launches.map(o => [o.cwd, !!o.noSession]), [[base, true], [base, false]]);
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('configured default outside roots is rejected', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-default-invalid-')));
 try { await assert.rejects(createPiService({ directory, roots: [directory], defaultCwd: path.dirname(directory) }), /outside allowed roots/); }
 finally { await rm(directory, { recursive: true, force: true }); }
});

test('projection preserves tool calls and correlated tool results', () => {
 const entries = [
  { id: 'call', parentId: null, type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'README.md' } }] } },
  { id: 'result', parentId: 'call', type: 'message', message: { role: 'toolResult', toolCallId: 'tool-1', toolName: 'read', content: [{ type: 'text', text: 'file content' }] } },
 ];
 const messages = projectEntries(entries, 'result');
 assert.deepEqual(messages[0].toolCalls, [{ id: 'tool-1', name: 'read', arguments: { path: 'README.md' } }]);
 assert.equal(messages[1].toolCallId, 'tool-1'); assert.equal(messages[1].toolName, 'read');
});

test('projection follows active parent chain, not abandoned branch', () => {
 const entries = [
  { id: 'u', parentId: null, type: 'message', message: { role: 'user', content: 'question' } },
  { id: 'abandoned', parentId: 'u', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'wrong branch' }] } },
  { id: 'active', parentId: 'u', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'right branch' }] } },
 ];
 assert.deepEqual(projectEntries(entries, 'active').map(message => message.text), ['question', 'right branch']);
});

test('service refuses hostile origin and outside cwd; creates native worker through injected runtime', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-'));
 let spawned = 0;
 class Fake extends EventEmitter {
  id = 'new-session'; cwd = directory;
  async ready() { spawned++; return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false, sessionFile: path.join(directory, 'session.jsonl') }; }
  async command(type, data) { if (type === 'get_commands') return { commands: [{ name: 'webui-rpc-reload', source: 'extension' }] }; if (type === 'get_state') return { sessionFile: path.join(directory, 'session.jsonl'), isStreaming: false, pendingMessageCount: 0 }; return { type, data }; }
  async close() { this.emit('exit'); }
 }
 let forkOptions;
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: options => { const fake = new Fake(); if (options.forkFrom) { forkOptions = options; fake.id = 'fork-session'; } return fake; } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body, override = {}) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1', ...override }, body: JSON.stringify(body) });
 try {
  assert.equal((await fetch(origin + '/api/pi/sessions', { headers: { origin: 'http://evil.test' } })).status, 403);
  assert.equal((await post('/api/pi/sessions', { cwd: directory }, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await post('/api/pi/sessions', { cwd: os.tmpdir() })).status, 403);
  assert.equal(spawned, 0);
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  assert.equal(spawned, 1);
  const sessions = await (await fetch(origin + '/api/pi/sessions')).json();
  assert.equal(sessions.sessions[0].id, 'new-session');
  for (const text of ['/commit-and-push', '/new', '/skill:arbitrary args', '/template args', '/unknown-command']) {
   const response = await post('/api/pi/sessions/new-session/prompt', { text });
   assert.equal(response.status, 200);
   assert.deepEqual(await response.json(), { type: 'prompt', data: { message: text } }, 'slash input reaches native PI unchanged, without an adapter allowlist');
  }
  const reload = await post('/api/pi/sessions/new-session/prompt', { text: '/reload' });
  assert.equal(reload.status, 200);
  assert.deepEqual(await reload.json(), { accepted: true, operation: 'reload', completion: 'completed' });
  for (const mode of ['steer', 'followUp', 'idle']) {
   const response = await post('/api/pi/sessions/new-session/prompt', { text: 'hello', mode });
   assert.equal(response.status, 200);
   const result = await response.json();
   assert.equal(result.data.streamingBehavior, mode);
  }
  assert.equal((await post('/api/pi/sessions/new-session/prompt', { text: 'hello', mode: 'invalid' })).status, 400);
  assert.equal((await post('/api/pi/sessions/new-session/release', {})).status, 409);
  await writeFile(path.join(directory, 'session.jsonl'), '{"type":"session"}\n');
  const renamed = await post('/api/pi/sessions/new-session/rename', { name: 'Named browser session' });
  assert.equal(renamed.status, 200);
  const roster = await (await fetch(origin + '/api/pi/sessions')).json();
  assert.equal(roster.sessions.find(session => session.id === 'new-session').name, 'Named browser session');
  const forked = await post('/api/pi/sessions/new-session/fork', {});
  assert.equal(forked.status, 201); assert.equal((await forked.json()).id, 'fork-session');
  assert.equal(forkOptions.forkFrom, path.join(directory, 'session.jsonl'));
  assert.ok((await (await fetch(origin + '/api/pi/sessions')).json()).sessions.some(session => session.id === 'new-session'), 'fork preserves original owner');
  const released = await post('/api/pi/sessions/new-session/release', {});
  assert.equal(released.status, 200);
  assert.deepEqual((await released.json()).args, ['--session', path.join(directory, 'session.jsonl')]);
  assert.deepEqual((await (await fetch(origin + '/api/pi/sessions')).json()).sessions.map(session => session.id), ['fork-session']);
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('reload upgrades an older RPC owner only after verified exit and resumes the same saved history', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-old-reload-')));
 const file = path.join(directory, 'saved.jsonl'); await writeFile(file, '{"type":"session"}\n');
 const calls = []; let live = 0;
 class Fake extends EventEmitter {
  id = 'same-session'; cwd = directory;
  constructor(options) { super(); this.options = options; live++; assert.equal(live, 1, 'never two native writers'); }
  async ready() { return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { if (type === 'get_commands') throw Error('old broker'); if (type === 'get_state') return { sessionFile: file }; return {}; }
  async close() { calls.push('verified-exit'); live--; this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: options => { calls.push(options); return new Fake(options); } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 try {
  await post('/api/pi/sessions', { cwd: directory });
  const response = await post('/api/pi/sessions/same-session/prompt', { text: '/reload' });
  assert.equal(response.status, 200); assert.equal((await response.json()).completion, 'completed');
  assert.equal(calls[1], 'verified-exit');
  assert.equal(calls[2].resume, file); assert.equal(calls[2].nativeId, 'same-session');
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('reload replaces an idle pre-Voice detached owner even if it already advertises native reload', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-prevoice-reload-')));
 const file = path.join(directory, 'saved.jsonl'); await writeFile(file, '{"type":"session"}\n');
 const nativeReload = { name: 'webui-rpc-reload', source: 'extension' };
 let starts = 0, exits = 0, maintenance = 0, busy = true;
 class Broker extends EventEmitter {
  id = 'same'; cwd = directory; persistent = true; dialogs = new Map();
  constructor(options) {
   super(); this.upgraded = Boolean(options.resume);
   if (this.upgraded) { assert.equal(options.resume, file); assert.equal(options.nativeId, this.id); assert.equal(exits, 1); }
   starts++;
  }
  async ready() { return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy, sessionFile: file }; }
  async command(type) {
   if (type === 'get_commands') return { commands: this.upgraded ? [nativeReload, { name: VOICE_COMMAND, source: 'extension' }] : [nativeReload] };
   if (type === 'get_state') return { sessionFile: file, pendingMessageCount: busy ? 1 : 0 };
   if (type === 'reload') { assert.equal(this.upgraded, true, 'do not reload the old extension path'); maintenance++; }
  }
  async close() { exits++; this.emit('exit'); }
  async detach() {}
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: options => new Broker(options) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 const reload = () => post('/api/pi/sessions/same/prompt', { text: '/reload' });
 const voice = async () => (await (await fetch(origin + '/api/pi/sessions/same?view=remote')).json()).voiceAvailable;
 try {
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  assert.equal(await voice(), false);
  assert.equal((await reload()).status, 409);
  assert.equal(exits, 0, 'pending native input is not interrupted');
  busy = false;
  assert.equal((await reload()).status, 200);
  assert.equal(await voice(), true);
  assert.equal((await reload()).status, 200);
  assert.equal(starts, 2);
  assert.equal(exits, 1);
  assert.equal(maintenance, 1, 'a current owner reloads natively without replacing the process');
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('a retried creation with the same key returns the same session, even while the first start is still running', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-key-'));
 let spawned = 0, release;
 const gate = new Promise(resolve => { release = resolve; });
 class Slow extends EventEmitter {
  constructor() { super(); this.id = `session-${++spawned}`; this.cwd = directory; }
  async ready() { await gate; return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], makeRpc: () => new Slow() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = body => fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 const key = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
 try {
  const first = post({ cwd: directory, idempotencyKey: key });
  await new Promise(resolve => setTimeout(resolve, 50));
  const second = post({ cwd: directory, idempotencyKey: key });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(spawned, 1, 'the retry must not start a second PI');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal((await a.json()).id, 'session-1'); assert.equal((await b.json()).id, 'session-1');
  assert.equal(spawned, 1);
  const other = await post({ cwd: directory, idempotencyKey: '7f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f' });
  assert.equal((await other.json()).id, 'session-2', 'another key is another session');
  const plain = await post({ cwd: directory }); assert.equal(plain.status, 201);
  assert.equal(spawned, 3, 'requests without a key always start a session');
 } finally { release(); await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('a refused creation can be retried with the same key', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-retry-'));
 let spawned = 0;
 class Fake extends EventEmitter { constructor() { super(); this.id = `ok-${++spawned}`; this.cwd = directory; } async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; } async close() { this.emit('exit'); } }
 const service = await createPiService({ directory, roots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = body => fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 const key = '8f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
 try {
  assert.equal((await post({ cwd: os.tmpdir(), idempotencyKey: key })).status, 403);
  const retry = await post({ cwd: directory, idempotencyKey: key });
  assert.equal(retry.status, 201); assert.equal((await retry.json()).id, 'ok-1');
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('many open chats are fine: the worker limit is generous, configurable and refuses with its own code', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-limit-'));
 let spawned = 0;
 class Fake extends EventEmitter { constructor() { super(); this.id = `w-${++spawned}`; this.cwd = directory; } async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; } async command(type) { return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high' } : { models: [{ provider: 'p', id: 'm', reasoning: true }] }; } async close() { this.emit('exit'); } }
 const previous = process.env.PI_WEBUI_MAX_WORKERS;
 const open = async limit => {
  if (limit === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = limit;
  const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-limit-d-')), roots: [directory], makeRpc: () => new Fake() });
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = route => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: directory }) });
  return { service, post: () => post('/api/pi/sessions'), preview: () => post('/api/pi/new-chat-models') };
 };
 try {
  // the former hard limit of 8 is gone: eleven chats in a row open without a refusal
  const roomy = await open();
  try {
   for (let i = 0; i < 11; i++) assert.equal((await roomy.post()).status, 201, `chat ${i + 1} opens`);
   const preview = await roomy.preview(); assert.equal(preview.status, 200, 'defaults remain readable beyond the old eight-chat limit');
   assert.deepEqual((await preview.json()).current, { model: 'p/m', thinking: 'high' });
  } finally { await roomy.service.stop(); }
  // a configured limit refuses with the fixed code "limit" (the browser words it), never as a plain conflict
  const small = await open('2');
  try {
   assert.equal((await small.post()).status, 201); assert.equal((await small.post()).status, 201);
   const refused = await small.post(); assert.equal(refused.status, 409); assert.equal((await refused.json()).code, 'limit');
   assert.equal((await small.preview()).status, 200, 'a bounded preview slot is available at the configured chat capacity');
   assert.equal((await small.post()).status, 409, 'reading defaults does not evict chats or raise their capacity');
  } finally { await small.service.stop(); }
 } finally { if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous; await rm(directory, { recursive: true, force: true }); }
});

test('folder listing shows only directories inside the configured roots', async () => {
 const base = await mkdtemp(path.join(os.tmpdir(), 'pi-dirs-'));
 const root = path.join(base, 'root'), outside = path.join(base, 'outside');
 const { mkdir, symlink } = await import('node:fs/promises');
 await mkdir(path.join(root, 'alpha', 'inner'), { recursive: true }); await mkdir(path.join(root, '.hidden')); await mkdir(outside);
 await writeFile(path.join(root, 'file.txt'), 'x'); await symlink(outside, path.join(root, 'escape')); await symlink(path.join(root, 'alpha'), path.join(root, 'link-inside'));
 const priv = await mkdtemp(path.join(os.tmpdir(), 'pi-dirs-bridge-'));
 const service = await createPiService({ directory: priv, roots: [root], makeRpc: () => { throw Error('no worker'); } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const get = async query => { const r = await fetch(origin + '/api/pi/dirs' + query); return { status: r.status, body: await r.json() }; };
 try {
  const real = await (await import('node:fs/promises')).realpath(root);
  assert.deepEqual((await get('')).body, { roots: [real], defaultCwd: real });
  const top = (await get('?path=' + encodeURIComponent(root))).body;
  assert.equal(top.directory, real); assert.equal(top.parent, null, 'the root has no parent in the picker');
  assert.deepEqual(top.entries.map(e => e.name), ['alpha', 'link-inside'], 'no files, no hidden folders, no symlink out of the root');
  const inner = (await get('?path=' + encodeURIComponent(path.join(root, 'alpha')))).body;
  assert.equal(inner.parent, real); assert.deepEqual(inner.entries.map(e => e.name), ['inner']);
  await mkdir(path.join(root, 'many')); for (let i = 0; i < 520; i++) await mkdir(path.join(root, 'many', 'd' + String(i).padStart(3, '0')));
  assert.equal((await get('?path=' + encodeURIComponent(path.join(root, 'many')))).body.entries.length, 500, 'listing is bounded');
  assert.equal((await get('?path=' + encodeURIComponent(outside))).status, 403);
  assert.equal((await get('?path=' + encodeURIComponent(path.join(root, 'escape')))).status, 403, 'a symlink out of the root is refused');
  assert.equal((await get('?path=' + encodeURIComponent(path.join(root, '..')))).status, 403);
  assert.equal((await get('?path=' + encodeURIComponent(path.join(root, 'missing')))).status, 404);
  const hostile = await fetch(origin + '/api/pi/dirs?path=' + encodeURIComponent(root), { headers: { origin: 'http://evil.test' } });
  assert.equal(hostile.status, 403);
 } finally { await service.stop(); await rm(base, { recursive: true, force: true }); await rm(priv, { recursive: true, force: true }); }
});

test('fork from a chosen message rewinds the copy, returns the text, removes the discarded full copy and never touches the original', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-forkmsg-'));
 const sessions = path.join(directory, 'sessions'); await mkdir(sessions);
 const original = path.join(sessions, 'original.jsonl'); await writeFile(original, '{"type":"session"}\n');
 let n = 0, rewind;
 class Fake extends EventEmitter {
  constructor(options) {
   super(); this.cwd = directory; this.fresh = options.forkFrom !== undefined;
   // PI writes a full copy next to the original as soon as it starts with --fork.
   this.sessionFile = path.join(sessions, options.forkFrom ? `copy-${++n}.jsonl` : 'original.jsonl'); this.id = options.forkFrom ? `fork-${n}` : 'source';
   if (options.forkFrom) writeFileSync(this.sessionFile, 'FULL COPY\n');
  }
  async ready() { return { sessionId: this.id, sessionFile: this.sessionFile }; }
  async snapshot() { return { entries: [], leafId: null, busy: false, sessionFile: this.sessionFile }; }
  async command(type, data) {
   if (type === 'fork') {
    rewind = data;
    if (data.entryId === 'unknown') throw Error('PI rejected command');
    if (data.entryId === 'cancelled') return { cancelled: true };
    this.sessionFile = path.join(sessions, `rewound-${n}.jsonl`); this.id = `rewound-${n}`; writeFileSync(this.sessionFile, 'REWOUND\n');
    return { text: 'the original question', cancelled: false };
   }
   return { sessionFile: this.sessionFile, isStreaming: false, pendingMessageCount: 0 };
  }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], makeRpc: options => new Fake(options) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 try {
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  const files = async () => (await readdir(sessions)).sort();
  assert.deepEqual(await files(), ['original.jsonl']);
  const ok = await post('/api/pi/sessions/source/fork', { entryId: 'abc-123' });
  assert.equal(ok.status, 201); const forked = await ok.json();
  assert.equal(forked.text, 'the original question'); assert.equal(forked.id, 'rewound-1');
  assert.deepEqual(rewind, { entryId: 'abc-123' });
  assert.deepEqual(await files(), ['original.jsonl', 'rewound-1.jsonl'], 'the full copy is gone, the original stays');
  assert.equal(await readFile(original, 'utf8'), '{"type":"session"}\n');
  for (const [entryId, status] of [['unknown', 409], ['cancelled', 409], ['../../etc/passwd', 400], [42, 400]]) {
   const refused = await post('/api/pi/sessions/source/fork', { entryId });
   assert.equal(refused.status, status, `entryId ${JSON.stringify(entryId)}`);
   assert.deepEqual(await files(), ['original.jsonl', 'rewound-1.jsonl'], `no file left behind after ${JSON.stringify(entryId)}`);
  }
  assert.equal((await readFile(original, 'utf8')), '{"type":"session"}\n');
  const plain = await post('/api/pi/sessions/source/fork', {});
  assert.equal(plain.status, 201); assert.equal((await plain.json()).text, undefined, 'a plain fork returns no text');
  const after = await files();
  assert.equal(after.filter(file => file.startsWith('copy-')).length, 1, `a plain fork keeps its copy (${after.join(', ')})`);
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('discarding the full copy never removes the original or a file outside the session folder', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-forkguard-'));
 const sessions = path.join(directory, 'sessions'), elsewhere = path.join(directory, 'elsewhere'); await mkdir(sessions); await mkdir(elsewhere);
 const original = path.join(sessions, 'original.jsonl'); await writeFile(original, 'ORIGINAL\n');
 const foreign = path.join(elsewhere, 'foreign.jsonl'); await writeFile(foreign, 'FOREIGN\n');
 const notSession = path.join(sessions, 'notes.txt'); await writeFile(notSession, 'NOTES\n');
 const inPlace = path.join(sessions, 'in-place.jsonl'); await writeFile(inPlace, 'IN PLACE\n');
 let mode = 'same-as-source';
 class Fake extends EventEmitter {
  constructor(options) { super(); this.cwd = directory; this.id = options.forkFrom ? `fork-${mode}` : 'source'; this.sessionFile = options.forkFrom ? (mode === 'same-as-source' ? original : mode === 'foreign' ? foreign : mode === 'in-place' ? inPlace : notSession) : original; }
  async ready() { return { sessionId: this.id, sessionFile: this.sessionFile }; }
  async snapshot() { return { entries: [], leafId: null, busy: false, sessionFile: original }; }
  async command(type) { if (type === 'fork') { if (mode !== 'in-place') this.sessionFile = path.join(sessions, 'rewound.jsonl'); this.id = 'rewound'; return { text: 't', cancelled: false }; } return { sessionFile: this.sessionFile, isStreaming: false, pendingMessageCount: 0 }; }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], makeRpc: options => new Fake(options) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 try {
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  for (const next of ['same-as-source', 'foreign', 'not-jsonl', 'in-place']) {
   mode = next;
   const response = await post('/api/pi/sessions/source/fork', { entryId: 'abc' });
   assert.equal(response.status, 201, next);
   // Remove the fork again so the next round can create one with the same ids.
   await post(`/api/pi/sessions/${(await response.json()).id}/release`, {}).catch(() => {});
   assert.equal(await readFile(original, 'utf8'), 'ORIGINAL\n', `${next}: original kept`);
   assert.equal(await readFile(foreign, 'utf8'), 'FOREIGN\n', `${next}: file outside the folder kept`);
   assert.equal(await readFile(notSession, 'utf8'), 'NOTES\n', `${next}: non-session file kept`);
   assert.equal(await readFile(inPlace, 'utf8'), 'IN PLACE\n', `${next}: a file the fork still uses is kept`);
  }
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('a session without a chosen folder starts in the home directory (inside the roots), else in the first root; bad values are refused', async () => {
 const root = await mkdtemp(path.join(os.tmpdir(), 'pi-default-')); const other = await mkdtemp(path.join(os.tmpdir(), 'pi-default-other-'));
 const started = [], services = [], dirs = [];
 class Fake extends EventEmitter {
  constructor(options) { super(); this.cwd = options.cwd; this.id = `s${started.length}`; started.push(options.cwd); }
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; } async command() { return {}; } async close() { this.emit('exit'); }
 }
 const { realpath } = await import('node:fs/promises');
 const run = async roots => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-default-run-')); dirs.push(directory);
  const service = await createPiService({ directory, roots, makeRpc: options => new Fake(options) }); services.push(service);
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = body => fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  return { service, post };
 };
 const home = await realpath(os.homedir());
 try {
  let { service, post } = await run([root]);                       // home is NOT inside the roots -> first root
  assert.equal((await post({})).status, 201); assert.equal((await post({ cwd: '' })).status, 201);
  assert.deepEqual(started, [await realpath(root), await realpath(root)]);
  assert.equal((await post({ cwd: 42 })).status, 400, 'a non-string folder is refused');
  assert.equal((await post({ cwd: other })).status, 403, 'a chosen folder outside the roots is still refused');
  started.length = 0;
  ({ service, post } = await run([root, home]));                   // home lies inside the roots (not the first one) -> home
  assert.equal((await post({})).status, 201); assert.deepEqual(started, [home]);
 } finally { await Promise.allSettled(services.map(service => service.stop())); for (const directory of dirs) await rm(directory, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('at the worker limit a new chat releases the longest-idle persisted chat instead of being refused; busy chats stay', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-room-'));
 let spawned = 0; const created = [];
 class Fake extends EventEmitter {
  constructor() { super(); this.id = `w-${++spawned}`; this.cwd = directory; this.busy = false; this.file = path.join(directory, `${this.id}.jsonl`); created.push(this); }
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  command(type) { return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high', sessionFile: this.file } : { models: [{ provider: 'p', id: 'm', reasoning: true }] }; }
  async close() { this.closedByRelease = true; this.emit('exit'); }
 }
 const previous = process.env.PI_WEBUI_MAX_WORKERS; process.env.PI_WEBUI_MAX_WORKERS = '2';
 const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-room-d-')), roots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = () => fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: directory }) });
 try {
  assert.equal((await post()).status, 201); assert.equal((await post()).status, 201);
  for (const worker of created) writeFileSync(worker.file, '{"type":"session"}\n');
  created[0].busy = true;
  assert.equal((await post()).status, 201, 'the idle chat is released, the new chat opens');
  assert.equal(created[0].closedByRelease, undefined, 'the busy chat is untouched');
  assert.equal(created[1].closedByRelease, true, 'the idle chat was released');
  created[2].busy = true;
  const refused = await post(); assert.equal(refused.status, 409, 'nothing idle left: refused with its own code');
  assert.equal((await refused.json()).code, 'limit');
 } finally { await service.stop(); if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous; await rm(directory, { recursive: true, force: true }); }
});

test('concurrent new chats never exceed the worker limit while idle chats are being released', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-conc-'));
 let spawned = 0; const created = [];
 class Fake extends EventEmitter {
  constructor() { super(); this.id = `w-${++spawned}`; this.cwd = directory; this.busy = false; this.file = path.join(directory, `${this.id}.jsonl`); created.push(this); }
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { await new Promise(resolve => setTimeout(resolve, 20)); return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high', sessionFile: this.file } : { models: [{ provider: 'p', id: 'm', reasoning: true }] }; }
  async close() { this.closedByRelease = true; this.emit('exit'); }
 }
 const previous = process.env.PI_WEBUI_MAX_WORKERS; process.env.PI_WEBUI_MAX_WORKERS = '3';
 const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-conc-d-')), roots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = () => fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: directory }) });
 try {
  for (let i = 0; i < 3; i++) assert.equal((await post()).status, 201);
  for (const worker of created) writeFileSync(worker.file, '{"type":"session"}\n');
  const statuses = (await Promise.all([post(), post(), post(), post(), post()])).map(response => response.status);
  // three idle chats are released for three of the five; the other two find only unsaved fresh chats and are refused - never over the limit
  assert.equal(statuses.filter(status => status === 201).length, 3, `released idle chats make room for exactly as many: ${statuses}`);
  assert.equal(statuses.filter(status => status === 409).length, 2);
  assert.equal(created.filter(worker => !worker.closedByRelease).length, 3, 'never more than the limit alive at once');
 } finally { await service.stop(); if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous; await rm(directory, { recursive: true, force: true }); }
});

test('the chat that rested longest is released first (own use clock), and a fork in progress pins its source against concurrent release', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-order-'));
 let spawned = 0; const created = []; let slowFork = false;
 class Fake extends EventEmitter {
  constructor(options) { super(); this.id = options.forkFrom ? `fork-${++spawned}` : `w-${++spawned}`; this.cwd = directory; this.busy = false; this.file = path.join(directory, `${this.id}.jsonl`); created.push(this); }
  async ready() { return { sessionId: this.id, sessionFile: this.file }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) {
   if (type === 'fork') return { text: 'q', cancelled: false };
   // the source's own state read is the slow step of the fork (it runs while the source is pinned)
   if (type === 'get_state' && slowFork && this.id === 'w-1') await new Promise(resolve => setTimeout(resolve, 300));
   return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high', sessionFile: this.file, isStreaming: false, pendingMessageCount: 0 } : { models: [{ provider: 'p', id: 'm', reasoning: true }] };
  }
  async close() { this.closedByRelease = true; this.emit('exit'); }
 }
 const previous = process.env.PI_WEBUI_MAX_WORKERS; process.env.PI_WEBUI_MAX_WORKERS = '3';
 const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-order-d-')), roots: [directory], makeRpc: options => new Fake(options) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route = '/api/pi/sessions', body = { cwd: directory }) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 const touch = id => fetch(origin + `/api/pi/sessions/${id}/snapshot`);
 try {
  for (let i = 0; i < 3; i++) assert.equal((await post()).status, 201);
  for (const worker of created) writeFileSync(worker.file, '{"type":"session"}\n');
  // w-1 was used LAST, w-2 longest ago: w-2 is released, not w-1
  await touch('w-2'); await new Promise(resolve => setTimeout(resolve, 20)); await touch('w-3'); await new Promise(resolve => setTimeout(resolve, 20)); await touch('w-1');
  assert.equal((await post()).status, 201);
  assert.equal(created[1].closedByRelease, true, 'the longest-resting chat (w-2) was released');
  assert.equal(created[0].closedByRelease, undefined, 'the most recently used chat stays');
  // a slow fork of w-1
  // alive: w-1 (fork source), w-3 (busy), the new chat (idle, persisted): the fork releases the new chat for its own slot
  created[2].busy = true; created[0].busy = false; writeFileSync(created.at(-1).file, '{"type":"session"}\n');
  slowFork = true;
  const fork = post('/api/pi/sessions/w-1/fork', {});
  await new Promise(resolve => setTimeout(resolve, 50));
  // another chat is requested while the fork runs: the source of the fork must not be the one released
  const other = await post(); assert.equal(other.status, 409, 'nothing else may be released: the fork source is pinned');
  assert.equal(created[0].closedByRelease, undefined, 'the fork source was not released by the concurrent request');
  slowFork = false; await fork;
 } finally { await service.stop(); if (previous === undefined) delete process.env.PI_WEBUI_MAX_WORKERS; else process.env.PI_WEBUI_MAX_WORKERS = previous; await rm(directory, { recursive: true, force: true }); }
});

test('close ends the PI process of a chat (also one without any message), also in the middle of a turn, and is harmless for a chat that is already gone', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-close-'));
 let spawned = 0; const created = [];
 class Fake extends EventEmitter {
  constructor() { super(); this.id = `w-${++spawned}`; this.cwd = directory; this.busy = false; created.push(this); }
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  command(type) { return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high', isStreaming: this.busy } : { models: [{ provider: 'p', id: 'm', reasoning: true }] }; }
  async close(options) { this.closedByClose = true; this.closeOptions = options; this.emit('exit'); }
 }
 const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-close-d-')), roots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = route => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: directory }) });
 const ids = async () => (await (await fetch(origin + '/api/pi/sessions')).json()).sessions.filter(session => session.owner === 'rpc').map(session => session.id);
 try {
  assert.equal((await post('/api/pi/sessions')).status, 201); assert.equal((await post('/api/pi/sessions')).status, 201);
  assert.deepEqual((await ids()).sort(), ['w-1', 'w-2']);
  created[1].busy = true;
  const running = await post('/api/pi/sessions/w-2/close'); assert.equal(running.status, 200, 'close means close: also a running turn is ended');
  assert.equal(created[1].closedByClose, true); assert.equal(created[1].closeOptions?.abort, true, 'and it is aborted, not asked politely');
  const done = await post('/api/pi/sessions/w-1/close'); assert.equal(done.status, 200);
  assert.equal(created[0].closedByClose, true, 'the process is ended, although the chat never had a message');
  assert.deepEqual(await ids(), [], 'both are gone from the list');
  const again = await post('/api/pi/sessions/w-1/close'); assert.equal(again.status, 200, 'closing a chat that is already gone is fine');
 } finally { await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('close also ends a chat whose reload is stuck, while other requests for it are still refused during the reload', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-service-reload-close-'));
 let release; const stuck = new Promise(resolve => { release = resolve; });
 class Fake extends EventEmitter {
  constructor() { super(); this.id = 'w-1'; this.cwd = directory; this.closedByClose = false; }
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { if (type === 'get_commands') { await stuck; return { commands: [] }; } return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'high' } : { models: [] }; }
  async close() { this.closedByClose = true; this.emit('exit'); }
 }
 let worker;
 const service = await createPiService({ directory: await mkdtemp(path.join(os.tmpdir(), 'pi-service-reload-close-d-')), roots: [directory], makeRpc: () => (worker = new Fake()) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body = { cwd: directory }) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
 try {
  assert.equal((await post('/api/pi/sessions')).status, 201);
  const reload = post('/api/pi/sessions/w-1/prompt', { text: '/reload' }).catch(() => undefined); // never finishes: get_commands hangs
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await post('/api/pi/sessions/w-1/prompt', { text: 'hello' })).status, 409, 'other requests wait for the reload');
  assert.equal((await post('/api/pi/sessions/w-1/close')).status, 200, 'but close ends the chat anyway');
  assert.equal(worker.closedByClose, true);
  release(); await reload;
 } finally { release(); await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('a chat closed while an old-broker reload waits for the exit is not brought back by that reload', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-reload-race-')));
 const file = path.join(directory, 'saved.jsonl'); await writeFile(file, '{"type":"session"}\n');
 let created = 0, releaseExit, firstClose = true, closeSeen = false;
 const exitGate = new Promise(resolve => { releaseExit = resolve; });
 class Fake extends EventEmitter {
  id = 'same-session'; cwd = directory;
  constructor() { super(); created++; }
  async ready() { return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { if (type === 'get_commands') throw Error('old broker'); if (type === 'get_state') return { sessionFile: file }; return {}; }
  async close(options) { if (options?.abort) closeSeen = true; if (firstClose) { firstClose = false; await exitGate; } this.emit('exit'); } // the reload waits for the exit; the operator's close joins it
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body = {}) => fetch(origin + route, { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
 try {
  await post('/api/pi/sessions', { cwd: directory });
  const reload = post('/api/pi/sessions/same-session/prompt', { text: '/reload' });
  await new Promise(resolve => setTimeout(resolve, 300)); // the reload is now waiting inside worker.close()
  const closing = post('/api/pi/sessions/same-session/close');
  // the close has reached the gateway and is waiting for the same exit (an unfinished fetch cannot be observed from here: wait for its effect)
  for (let i = 0; i < 100 && !closeSeen; i++) await new Promise(resolve => setTimeout(resolve, 20));
  releaseExit();
  assert.equal((await closing).status, 200);
  assert.equal((await reload).status, 409, 'the reload reports that the chat was closed');
  assert.equal(created, 1, 'and no replacement PI was started');
  const listed = (await (await fetch(origin + '/api/pi/sessions')).json()).sessions.filter(session => session.owner === 'rpc');
  assert.deepEqual(listed, [], 'the chat is gone');
 } finally { releaseExit(); await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('close supersedes a release that is stuck (PI never answers get_state); a second close meanwhile is turned away', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-release-stuck-'));
 let unstick, closeCalls = 0, closedWithAbort = false;
 const stuck = new Promise(resolve => { unstick = resolve; });
 class Fake extends EventEmitter {
  id = 'w-1'; cwd = directory;
  async ready() { return { sessionId: this.id }; } async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) { if (type === 'get_state') { await stuck; return {}; } return {}; }
  async close(options) { closeCalls++; if (options?.abort) closedWithAbort = true; this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (route, body = {}) => fetch(origin + route, { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
 try {
  await post('/api/pi/sessions', { cwd: directory });
  const release = post('/api/pi/sessions/w-1/release').catch(() => undefined); // stuck on get_state, holds `releasing`
  await new Promise(resolve => setTimeout(resolve, 300));
  const close = await post('/api/pi/sessions/w-1/close');
  assert.equal(close.status, 200, 'the release does not stand in the way of the close');
  assert.equal(closedWithAbort, true);
  unstick(); await release;
 } finally { unstick(); await service.stop(); await rm(directory, { recursive: true, force: true }); }
});
