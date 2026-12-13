import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile, readdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { displayEvent, lineReader } from '../pi-adapter/wire-events.mjs';
import { RpcOwner } from '../pi-adapter/rpc-owner.mjs';
import { PersistentRpc, recoverRpc } from '../pi-adapter/persistent-rpc.mjs';
import { createPiService } from '../pi-adapter/service.mjs';
import connector from '../pi-adapter/extension.mjs';
import { createOwnerServer } from '../pi-adapter/owner-server.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) { const end = Date.now() + 5000; while (!check()) { if (Date.now() > end) throw Error('Condition timed out'); await pause(10); } }

test('display projection bounds huge tool receipts and cumulative messages without touching native data', () => {
 const event = { type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'x'.repeat(33 * 1024 * 1024) }, { type: 'image', data: 'secret-image' }], details: { enormous: 'x'.repeat(100000) } } };
 const result = displayEvent(event);
 assert.equal(result.type, event.type); assert.equal(result.toolCallId, 'call');
 assert.ok(Buffer.byteLength(JSON.stringify(result)) < 100000);
 assert.equal(result.result.content[1].data, undefined);
 assert.equal(event.result.content[0].text.length, 33 * 1024 * 1024);
 const delta = displayEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'next', partial: { content: event.result.content } } });
 assert.equal(delta.assistantMessageEvent.delta, 'next'); assert.equal(delta.assistantMessageEvent.partial, undefined);
});

test('line limit applies per record, discards across chunks and resumes at newline', () => {
 const seen = []; let discarded = 0;
 const consume = lineReader({ maxBytes: 40, onRecord: value => seen.push(value), onDiscard: () => discarded++ });
 consume('{"large":"' + 'x'.repeat(41)); consume('x'.repeat(50)); consume('"}\n{"ok":1}\n{"ok":2}\n');
 for (let i = 0; i < 10; i++) consume('{"ok":3}\n');
 assert.equal(discarded, 1); assert.equal(seen.length, 12); assert.deepEqual(seen[0], { ok: 1 });
});

test('oversized RPC output never kills PI or prevents later abort/control receipt', async () => {
 const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); let kills = 0; child.kill = () => kills++;
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child });
 let discarded = 0; owner.on('diagnostic', () => discarded++);
 child.stdout.write('{"type":"tool_execution_end","text":"');
 for (let i = 0; i < 18; i++) child.stdout.write('x'.repeat(1024 * 1024));
 child.stdout.write('"}\n');
 assert.equal(kills, 0); assert.equal(owner.closed, undefined); assert.equal(discarded, 1);
 const command = once(child.stdin, 'data'); const answer = owner.command('abort'); const [bytes] = await command;
 child.stdout.write(JSON.stringify({ type: 'response', id: JSON.parse(bytes).id, success: true, data: { ok: true } }) + '\n');
 assert.deepEqual(await answer, { ok: true }); owner.fail();
});

test('connector oversized receipt retains owner and repeated session_start leaves only current registration', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pc-')); const previous = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map();
 connector({ on: (name, fn) => handlers.set(name, fn), registerCommand() {} });
 const ctx = id => ({ mode: 'tui', cwd: directory, isIdle: () => true, sessionManager: { getSessionId: () => id, getSessionName: () => id, getBranch: () => [], getLeafId: () => null } });
 try {
  handlers.get('session_start')({}, ctx('one')); await until(() => server.list().length === 1);
  handlers.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'call', result: { content: [{ type: 'text', text: 'x'.repeat(33 * 1024 * 1024) }] } });
  await pause(100); assert.deepEqual(server.list().map(item => item.id), ['one']);
  assert.ok(await server.command('one', 'snapshot-page'));
  handlers.get('session_start')({}, ctx('two')); await until(() => server.list().length === 1 && server.list()[0].id === 'two');
  await pause(800); assert.deepEqual(server.list().map(item => item.id), ['two']);
 } finally { handlers.get('session_shutdown')(); await server.close(); if (previous === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = previous; await rm(directory, { recursive: true, force: true }); }
});

async function fixture(directory) {
 const executable = path.join(directory, 'pi-fixture');
 await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
let busy = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const frame = JSON.parse(line); let data = {};
 if (frame.type === 'get_state') data = { sessionId: 'persistent-test', sessionFile: ${JSON.stringify(path.join(directory, 'history.jsonl'))}, isStreaming: busy };
 if (frame.type === 'get_entries') data = { entries: [], leafId: null, padding: 'x'.repeat(2 * 1024 * 1024) };
 if (frame.type === 'prompt') { busy = frame.message !== 'uncertain'; fs.appendFileSync(${JSON.stringify(path.join(directory, 'prompts'))}, frame.message + '\\n'); }
 if (frame.type === 'abort') busy = false;
 console.log(JSON.stringify({ type: 'response', id: frame.id, success: true, data }));
 if (frame.type === 'prompt') console.log(JSON.stringify({ type: 'agent_start' }));
 if (frame.type === 'abort') console.log(JSON.stringify({ type: 'agent_settled' }));
}).on('close', () => process.exit());
`, { mode: 0o700 }); return executable;
}

test('detached owner preserves PID, busy reservation and exactly one prompt across gateway stop/start', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pr-')); const executable = await fixture(directory);
 let service, second, probe;
 try {
  service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], executable });
  let origin = `http://127.0.0.1:${service.server.address().port}`;
  const creationKey = randomUUID();
  const created = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify({ cwd: directory, idempotencyKey: creationKey }) });
  assert.equal(created.status, 201); const { id } = await created.json(); assert.equal(id, 'persistent-test');
  const probes = await recoverRpc(directory); probe = probes[0]; assert.ok(probe); const hello = await probe.request('hello');
  assert.equal((await probe.snapshot()).padding.length, 2 * 1024 * 1024, 'history above display budget remains supported');
  const duplicate = new PersistentRpc({ directory, cwd: directory, executable, resume: path.join(directory, 'history.jsonl') });
  await assert.rejects(duplicate.ready(), /broker exited|startup/);
  duplicate.detach(); // The first broker already locks the as-yet-unwritten file.
  const key = probe.key;
  const endpoint = path.join(directory, '.r' + key), hidden = endpoint + '.hidden';
  await rename(endpoint, hidden);
  const interruptedRecovery = await recoverRpc(directory);
  const recovered = interruptedRecovery.find(worker => worker.id === 'persistent-test');
  for (const other of interruptedRecovery) if (other !== recovered) other.detach();
  assert.ok(recovered); assert.equal(recovered.closed, true, 'unreachable owner identity remains reserved');
  await rename(hidden, endpoint);
  await until(() => recovered.closed === false && !recovered.peer.destroyed);
  assert.equal((await recovered.command('get_state')).sessionId, 'persistent-test', 'initial rejected attachment is replaced after reconnect');
  await recovered.command('prompt', { message: 'uncertain' });
  const reservation = await recovered.command('get_state');
  assert.equal(reservation.brokerBusy, true); assert.equal(reservation.isStreaming, true, 'broker reservation wins over idle native state');
  await recovered.command('abort');
  await writeFile(path.join(directory, 'prompts'), '');
  recovered.detach();
  const lost = once(probe, 'interrupted'); probe.peer.destroy(); await lost;
  await until(() => probe.closed === false && !probe.peer.destroyed);
  assert.equal((await probe.request('hello')).pid, hello.pid, 'socket interruption reconnects to same PI');
  await probe.command('prompt', { message: 'exactly-once' });
  const savedHistory = [
    { type: 'session', version: 3, id, cwd: directory },
    { type: 'session_info', id: 'name', parentId: null, name: 'Deployment and documentation' },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n';
  await writeFile(path.join(directory, 'history.jsonl'), savedHistory);
  await service.stop(); service = undefined;
  second = await createPiService({ directory, roots: [directory], sessionRoots: [directory], executable });
  origin = `http://127.0.0.1:${second.server.address().port}`;
  const sessions = await (await fetch(origin + '/api/pi/sessions')).json();
  assert.equal(sessions.sessions.filter(item => item.id === id && item.connected).length, 1);
  assert.equal(sessions.sessions.find(item => item.id === id).name, 'Deployment and documentation', 'recovered live RPC owner retains its native saved title');
  assert.equal(await readFile(path.join(directory, 'history.jsonl'), 'utf8'), savedHistory, 'display recovery never rewrites native history');
  const after = await probe.request('hello'); assert.equal(after.pid, hello.pid); assert.equal(after.busy, true);
  const retry = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify({ cwd: directory, idempotencyKey: creationKey }) });
  assert.equal(retry.status, 200); assert.equal((await retry.json()).id, id, 'creation retry reattaches instead of starting another writer');
  const refused = await fetch(origin + '/api/pi/sessions/' + id + '/prompt', { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'do-not-replay' }) });
  assert.equal(refused.status, 409);
  assert.deepEqual((await refused.json()).reason, 'busy');
  const knownRefusal = await probe.command('prompt', { message: 'do-not-replay' }).then(() => null, error => error);
  assert.equal(knownRefusal.notDelivered, true); assert.equal(knownRefusal.reason, 'busy');
  assert.equal(await readFile(path.join(directory, 'prompts'), 'utf8'), 'exactly-once\n');
  await probe.command('abort'); await probe.close(); probe = undefined;
 } finally { if (probe) { await probe.command('abort').catch(() => {}); await probe.close().catch(() => {}); } await service?.stop(); await second?.stop(); await rm(directory, { recursive: true, force: true }); }
});


test('idle submission returns before settlement and delivers FIFO exactly once after the broker deadline', { timeout: 45_000 }, async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pi-idle-')); const executable = await fixture(directory);
 let service, probe;
 try {
  service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], executable });
  const origin = `http://127.0.0.1:${service.server.address().port}`, id = 'persistent-test';
  const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  [probe] = await recoverRpc(directory);
  await probe.command('prompt', { message: 'running' });
  const endpoint = `/api/pi/sessions/${id}/prompt`;
  const first = { text: 'one', mode: 'idle', submissionId: randomUUID() }, second = { ...first, text: 'two', submissionId: randomUUID() };
  const status = ({ submissionId }) => fetch(`${origin}/api/pi/sessions/${id}/idle-submission?id=${submissionId}`).then(r => r.json());
  for (const body of [first, first, second]) {
   const response = await post(endpoint, body);
   assert.equal(response.status, 202); assert.deepEqual(await response.json(), { queued: true });
  }
  assert.equal((await post(endpoint, { ...first, text: 'different' })).status, 409);
  assert.deepEqual(await status(first), { status: 'queued' });
  await pause(30_150);
  assert.deepEqual(await status(first), { status: 'queued' });
  assert.equal(await readFile(path.join(directory, 'prompts'), 'utf8'), 'running\n');
  await probe.command('abort');
  for (let i = 0; i < 50 && (await status(first)).status === 'queued'; i++) await pause(20);
  assert.deepEqual(await status(first), { status: 'accepted' });
  assert.deepEqual(await status(second), { status: 'queued' });
  const duplicate = await post(endpoint, first); assert.deepEqual(await duplicate.json(), { accepted: true });
  assert.equal(await readFile(path.join(directory, 'prompts'), 'utf8'), 'running\none\n');
  await probe.command('abort');
  for (let i = 0; i < 50 && (await status(second)).status === 'queued'; i++) await pause(20);
  assert.deepEqual(await status(second), { status: 'accepted' });
  assert.equal(await readFile(path.join(directory, 'prompts'), 'utf8'), 'running\none\ntwo\n');
 } finally { if (probe) await probe.close({ abort: true }); await service?.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('hard gateway process death leaves busy native PI alive and recoverable without another prompt', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pk-')); const executable = await fixture(directory);
 const module = fileURLToPath(new URL('../pi-adapter/persistent-rpc.mjs', import.meta.url));
 const code = `import { PersistentRpc } from ${JSON.stringify(module)};
 const owner = new PersistentRpc(${JSON.stringify({directory, cwd: directory, executable})});
 await owner.ready(); await owner.command('prompt', { message: 'survive-crash' });
 console.log(JSON.stringify(await owner.request('hello'))); setInterval(() => {}, 10000);`;
 const gateway = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
 let owner;
 try {
  const [bytes] = await once(gateway.stdout, 'data'); const before = JSON.parse(bytes.toString());
  const exited = once(gateway, 'exit'); gateway.kill('SIGKILL'); await exited;
  [owner] = await recoverRpc(directory); assert.ok(owner);
  const after = await owner.request('hello'); assert.equal(after.pid, before.pid); assert.equal(after.busy, true);
  assert.equal(await readFile(path.join(directory, 'prompts'), 'utf8'), 'survive-crash\n');
  await owner.command('abort'); await owner.close(); owner = undefined;
 } finally {
  gateway.kill('SIGKILL');
  if (owner) { await owner.command('abort').catch(() => {}); await owner.close().catch(() => {}); }
  await rm(directory, { recursive: true, force: true });
 }
});

test('only answerable RPC questions become dialogs; notifications and status lines with an id never do, also after a gateway restart', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pd-'));
 const executable = path.join(directory, 'pi-ui-fixture');
 await writeFile(executable, `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const frame = JSON.parse(line); let data = {};
 if (frame.type === 'get_state') data = { sessionId: 'dialog-test', sessionFile: ${JSON.stringify(path.join(directory, 'history.jsonl'))}, isStreaming: false };
 if (frame.type === 'get_entries') data = { entries: [], leafId: null };
 console.log(JSON.stringify({ type: 'response', id: frame.id, success: true, data }));
 if (frame.type === 'prompt') for (const request of [
  { type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'done', notifyType: 'info' },
  { type: 'extension_ui_request', id: 'n2', method: 'setStatus', statusKey: 'k', statusText: 'working' },
  { type: 'extension_ui_request', id: 'n3', method: 'setWidget', widgetKey: 'w', widgetLines: ['x'] },
  { type: 'extension_ui_request', id: 'q1', method: 'confirm', title: 'Really?', message: 'Delete it' },
 ]) console.log(JSON.stringify(request));
 if (frame.type === 'abort') console.log(JSON.stringify({ type: 'agent_settled' }));
}).on('close', () => process.exit());
`, { mode: 0o700 });
 // The first gateway dies hard (as in the crash test); the broker and the native process survive and the next gateway recovers them.
 const module = fileURLToPath(new URL('../pi-adapter/persistent-rpc.mjs', import.meta.url));
 const code = `import { PersistentRpc } from ${JSON.stringify(module)};
 const owner = new PersistentRpc(${JSON.stringify({ directory, cwd: directory, executable })});
 await owner.ready(); await owner.command('prompt', { message: 'go' });
 const until = async check => { for (const end = Date.now() + 10000; !check() && Date.now() < end;) await new Promise(r => setTimeout(r, 20)); };
 await until(() => owner.dialogs.has('q1')); await new Promise(r => setTimeout(r, 100));
 console.log(JSON.stringify([...owner.dialogs.keys()])); setInterval(() => {}, 10000);`;
 const gateway = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
 let owner;
 try {
  const [bytes] = await once(gateway.stdout, 'data');
  assert.deepEqual(JSON.parse(bytes.toString()), ['q1'], 'only the confirm question is pending');
  const exited = once(gateway, 'exit'); gateway.kill('SIGKILL'); await exited;
  [owner] = await recoverRpc(directory); assert.ok(owner);
  await until(() => owner.closed === false && !owner.peer.destroyed);
  assert.deepEqual([...owner.dialogs.keys()], ['q1'], 'the recovered owner holds only the real question');
  assert.deepEqual((await owner.snapshot()).dialogs.map(dialog => dialog.id), ['q1']);
  await owner.command('abort'); await owner.close(); owner = undefined;
 } finally {
  gateway.kill('SIGKILL');
  if (owner) { await owner.command('abort').catch(() => {}); await owner.close().catch(() => {}); }
  await rm(directory, { recursive: true, force: true });
 }
});
