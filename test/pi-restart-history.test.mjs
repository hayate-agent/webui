import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { currentBootId } from '../pi-adapter/owner-socket-recovery.mjs';
import { recoverRpc } from '../pi-adapter/persistent-rpc.mjs';
import { createPiService } from '../pi-adapter/service.mjs';

const sessionId = 'c41b1ed3-8cee-4506-a15d-07b624b70701';
const key = 'a8dc2a65866effed';

async function fixture(t) {
 const directory = await mkdtemp(path.join(tmpdir(), 'pih-'));
 t.after(() => rm(directory, { recursive: true, force: true }));
 const cwd = directory, sessionRoots = [path.join(directory, 'sessions')];
 const file = path.join(sessionRoots[0], `pi_${sessionId}.jsonl`);
 const entries = Array.from({ length: 70 }, (_, n) => ({ type: 'message', id: `m${n}`, parentId: n ? `m${n - 1}` : null, message: { role: 'user', content: `saved message ${n}` } }));
 const history = [{ type: 'session', id: sessionId, cwd, version: 3 }, ...entries].map(row => JSON.stringify(row) + '\n').join('');
 await mkdir(sessionRoots[0]); await mkdir(path.join(directory, 'rpc'), { mode: 0o700 });
 await writeFile(file, history);
 const old = new Date(Date.now() - 7 * 86400000);
 await utimes(file, old, old);
 const manifest = path.join(directory, 'rpc', key + '.json'), socket = path.join(directory, '.r' + key);
 const record = (bootId, extra) => writeFile(manifest, JSON.stringify({ version: 1, id: sessionId, key, cwd, bootId, ...extra }), { mode: 0o600 });
 const options = { directory, sessionRoots, roots: [cwd] };
 return { ...options, options, cwd, file, history, manifest, socket, record };
}

const originOf = service => `http://127.0.0.1:${service.server.address().port}`;
const post = (origin, route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
const route = `/api/pi/sessions/${sessionId}`;
const page = (origin, before = '') => fetch(origin + route + '?view=remote' + (before ? `&before=${before}` : ''));
const sessions = async origin => (await (await fetch(origin + '/api/pi/sessions')).json()).sessions;

async function broker(f, { stallReads = false } = {}) {
 let prompts = 0, hello = 0;
 const server = net.createServer(peer => {
  peer.on('error', () => {}); peer.setEncoding('utf8'); let carry = '';
  peer.on('data', data => {
   carry += data;
   let end;
   while ((end = carry.indexOf('\n')) !== -1) {
    const request = JSON.parse(carry.slice(0, end)); carry = carry.slice(end + 1);
    if (request.type === 'hello' && ++hello > 1 && stallReads) continue;
    if (request.type === 'prompt') prompts++;
    const response = request.type === 'hello' ? { state: { sessionId, sessionFile: f.file, isStreaming: false }, busy: false, dialogs: [] }
     : request.type === 'get_entries' ? { entries: [], leafId: 'm69' } : {};
    peer.write(JSON.stringify({ type: 'response', id: request.id, success: true, data: response }) + '\n');
   }
  });
 });
 server.listen(f.socket); await once(server, 'listening');
 await chmod(f.socket, 0o600);
 return { server, prompts: () => prompts };
}

async function assertSavedHistory(origin, { interrupted }) {
 const response = await page(origin);
 assert.equal(response.status, 200);
 const history = await response.json();
 assert.equal(history.readOnly, true);
 assert.equal(history.stale, interrupted || undefined);
 assert.equal(history.busy, interrupted ? undefined : false);
 assert.deepEqual(history.dialogs, []);
 assert.equal(history.messages.length, 64);
 assert.equal(history.messages.at(-1).text, 'saved message 69');
 const older = await page(origin, history.before);
 assert.equal(older.status, 200);
 const previous = await older.json();
 assert.deepEqual(previous.messages.map(row => row.id), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
 assert.equal(previous.immutable, interrupted ? undefined : true);
 if (interrupted) assert.equal(older.headers.get('cache-control'), 'no-store');
 assert.equal((await page(origin, 'foreign-cursor')).status, 409);
 assert.equal((await (await fetch(origin + route + '/outline')).json()).total, 70);
 assert.ok((await (await fetch(origin + route + '/around?message=m1')).json()).messages.some(row => row.id === 'm1'));
 const local = await fetch(origin + route);
 assert.equal(local.status, 200); assert.equal((await local.json()).readOnly, true);
}

test('a previous-boot broker releases only its reservation; old link and saved selection still read the history', { timeout: 15000 }, async t => {
 const boot = await currentBootId(); if (!boot) return t.skip('Kernel boot identity not available');
 const f = await fixture(t); await f.record(boot === '00000000-0000-0000-0000-000000000001' ? '00000000-0000-0000-0000-000000000002' : '00000000-0000-0000-0000-000000000001');
 for (let restart = 0; restart < 2; restart++) {
  const service = await createPiService(f.options);
  try {
   const origin = originOf(service);
   const [saved] = await sessions(origin);
   assert.equal(saved.owner, 'disk'); assert.equal(saved.nativeId, sessionId);
   assert.equal(saved.fromPreviousBoot, true, 'an old selected chat keeps its dashboard binding across gateway restarts');
   await assertSavedHistory(origin, { interrupted: false });
   assert.equal((await post(origin, route + '/prompt', { text: 'must not start PI' })).status, 503);
  } finally { await service.stop(); }
 }
 assert.equal(JSON.parse(await readFile(f.manifest, 'utf8')).id, sessionId, 'the prior receipt requires no cleanup');
 assert.equal(await readFile(f.file, 'utf8'), f.history);
});

test('an ambiguous legacy owner remains reserved while its persisted history is immediately readable', { timeout: 15000 }, async t => {
 const f = await fixture(t); await f.record(undefined);
 const service = await createPiService({ ...f.options, makeRpc: () => assert.fail('must not start a second writer') }); t.after(() => service.stop());
 const origin = originOf(service);
 const [row] = await sessions(origin);
 assert.deepEqual([row.id, row.connected, row.readOnly], [sessionId, false, true]);
 await assertSavedHistory(origin, { interrupted: true });
 assert.equal((await post(origin, route + '/prompt', { text: 'do not dispatch' })).status, 503);
 assert.equal((await post(origin, route + '/prompt', { text: 'do not queue', mode: 'idle', submissionId: '00000000-1111-2222-3333-444444444444' })).status, 503);
 assert.equal(JSON.parse(await readFile(f.manifest, 'utf8')).id, sessionId);
 assert.equal(await readFile(f.file, 'utf8'), f.history);
 const b = await broker(f);
 try {
  for (let i = 0; i < 50 && !(await sessions(origin))[0].connected; i++) await pause(50);
  assert.equal((await sessions(origin))[0].connected, true, 'same broker identity reattaches');
  const live = await (await page(origin)).json();
  assert.equal(live.readOnly, false); assert.equal(live.stale, undefined);
  assert.equal(b.prompts(), 0, 'nothing is replayed on reattachment');
 } finally { await service.stop(); await new Promise(resolve => b.server.close(resolve)); }
});

test('a broker that stops answering live reads falls back within the relay budget', { timeout: 15000 }, async t => {
 const f = await fixture(t); await f.record(await currentBootId());
 const b = await broker(f, { stallReads: true });
 let service;
 try {
  service = await createPiService(f.options);
  const origin = originOf(service);
  assert.equal((await sessions(origin))[0].connected, true);
  const response = await fetch(origin + route + '?view=remote', { signal: AbortSignal.timeout(7000) });
  assert.equal(response.status, 200);
  const history = await response.json();
  assert.equal(history.stale, true); assert.equal(history.readOnly, true);
  assert.equal(history.messages.at(-1).id, 'm69');
 } finally { await service?.stop(); await new Promise(resolve => b.server.close(resolve)); }
});

test('a legacy or malformed boot id is never proof of death', { timeout: 7000 }, async t => {
 const f = await fixture(t);
 const actual = await currentBootId(); if (!actual) return t.skip('Kernel boot identity not available');
 await f.record('not-a-boot-id', { starting: true });
 const [worker] = await recoverRpc(f.directory);
 try { assert.equal(worker.id, sessionId); assert.equal(worker.closed, true); assert.equal((await stat(f.manifest)).isFile(), true); }
 finally { worker?.detach(); }
});

test('a replaced catalog file cannot be returned as another session through a stale native link', { timeout: 7000 }, async t => {
 const boot = await currentBootId(); if (!boot) return t.skip('Kernel boot identity not available');
 const f = await fixture(t);
 await f.record(boot === '00000000-0000-0000-0000-000000000001' ? '00000000-0000-0000-0000-000000000002' : '00000000-0000-0000-0000-000000000001');
 const service = await createPiService(f.options); t.after(() => service.stop());
 const origin = originOf(service);
 const cached = await page(origin);
 assert.equal(cached.status, 200);
 assert.equal((await cached.json()).stale, undefined, 'the page qualifies for the retained-history cache');
 const replacement = f.file + '.new';
 await writeFile(replacement, f.history.replace(sessionId, 'a41b1ed3-8cee-4506-a15d-07b624b70701').replace('saved message 69', 'foreign message'));
 await rename(replacement, f.file);
 const response = await page(origin);
 assert.equal(response.status, 409);
 assert.ok(!(await response.text()).includes('foreign message'));
});
