import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RpcOwner } from '../pi-adapter/rpc-owner.mjs';
import { PersistentRpc } from '../pi-adapter/persistent-rpc.mjs';
import { createPiService } from '../pi-adapter/service.mjs';
import { createEventLog, createPiEventNormalizer } from '../pi-adapter/event-log.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function fakeOwner() {
 const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
 const commands = [];
 child.stdin.on('data', bytes => commands.push(JSON.parse(bytes)));
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child });
 const answer = (command, data = {}, success = true) => child.stdout.write(JSON.stringify({ type: 'response', id: command.id, success, data }) + '\n');
 return { owner, child, commands, answer };
}

test('compact reserves before state, rejects concurrent input, acknowledges start and holds until native receipt', async () => {
 const { owner, child, commands, answer } = fakeOwner(); const events = []; owner.on('event', event => events.push(event));
 try {
  const start = owner.startCompaction({ customInstructions: 'Keep decisions' });
  assert.equal(owner.busy, true);
  await assert.rejects(owner.startCompaction(), /busy/);
  for (const [type, data] of [['prompt', { streamingBehavior: 'steer' }], ['fork', {}], ['set_model', {}], ['abort', {}]]) await assert.rejects(owner.command(type, data), /busy/);
  assert.deepEqual(commands.map(c => c.type), ['get_state']);
  answer(commands[0], { isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
  assert.deepEqual(await start, { accepted: true, operation: 'compact', completion: 'event' });
  assert.equal(commands[1].type, 'compact'); assert.equal(commands[1].customInstructions, 'Keep decisions');
  assert.equal(owner.pending.get(commands[1].id).timer, undefined, 'no short RPC timeout for native compaction');
  child.stdout.write('{"type":"agent_settled"}\n'); assert.equal(owner.busy, true, 'native abort/settled during compact must not release admission');
  const snapshot = owner.snapshot(); answer(commands[2], { isCompacting: true }); await pause(0); answer(commands[3], { entries: [] }); await snapshot;
  assert.equal(owner.busy, true);
  answer(commands[1]); await pause(0);
  assert.equal(owner.busy, false); assert.ok(events.some(e => e.type === 'webui_compaction_end' && e.success));
 } finally { owner.fail(); }
});

test('compact checks native busy/queue, rejects bad instructions and releases on known failure', async () => {
 for (const state of [{ isStreaming: true }, { isCompacting: true }, { pendingMessageCount: 1 }]) {
  const { owner, commands, answer } = fakeOwner();
  try { const start = owner.startCompaction(); answer(commands[0], state); await assert.rejects(start, /busy/); assert.equal(commands.length, 1); assert.equal(owner.compactReserved, false); }
  finally { owner.fail(); }
 }
 const { owner, child, commands, answer } = fakeOwner();
 const events = []; owner.on('event', event => events.push(event));
 try {
  await assert.rejects(owner.startCompaction({ customInstructions: 'x'.repeat(4001) }), /Invalid/);
  await assert.rejects(owner.startCompaction({ unknown: true }), /Invalid/);
  const start = owner.startCompaction(); answer(commands[0]); await start;
  child.stdout.write(JSON.stringify({ type: 'compaction_end', errorMessage: 'Compaction failed: provider safeguards refusal; private detail' }) + '\n');
  answer(commands[1], {}, false); await pause(0); assert.equal(owner.busy, false);
  assert.deepEqual(events.find(e => e.type === 'webui_compaction_end'), { type: 'webui_compaction_end', success: false, reason: 'provider-refused' });
 } finally { owner.fail(); }
});

test('compact emits bounded maintenance progress and refreshes history on completion/failure', () => {
 const log = createEventLog(); const normalizer = createPiEventNormalizer(log);
 normalizer.handle('s', { type: 'webui_compaction_start' });
 normalizer.handle('s', { type: 'webui_compaction_end', success: false });
 const events = log.since('s', 0).events;
 assert.equal(events[0].data.waiting, 'Compacting context');
 assert.deepEqual(events.filter(e => e.kind === 'maintenance.status').map(e => e.data.status), ['running', 'failed']);
 assert.equal(events.at(-1).kind, 'history.reset');
});

test('HTTP /compact uses persistent broker native maintenance, never a model prompt; rejects unsafe variants', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'pcompact-'));
 const executable = path.join(directory, 'pi-fixture');
 const history = path.join(directory, 'history.jsonl');
 await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
let compacting = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const c = JSON.parse(line);
 fs.appendFileSync(${JSON.stringify(path.join(directory, 'commands'))}, c.type + '\\n');
 const reply = data => console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data }));
 if (c.type === 'get_state') return reply({ sessionId: 'compact-test', sessionFile: ${JSON.stringify(history)}, isStreaming: false, isCompacting: compacting, pendingMessageCount: 0 });
 if (c.type === 'get_entries') return reply({ entries: [], leafId: null });
 if (c.type === 'compact') { compacting = true; return setTimeout(() => { compacting = false; reply({ tokensBefore: 250000 }); }, 250); }
 reply({});
}).on('close', () => process.exit());
`, { mode: 0o700 });
 let service, probe;
 try {
  service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], executable });
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = (route, body, hostile = false) => fetch(origin + '/api/pi/sessions' + route, { method: 'POST', headers: { origin: hostile ? 'http://evil.test' : origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  assert.equal((await post('', { cwd: directory })).status, 201);
  for (const body of [{ text: '/compact', attachments: [{ id: 'a' }] }, { text: '/compact', mode: 'steer' }, { text: '/compact ' + 'x'.repeat(4001) }]) assert.equal((await post('/compact-test/prompt', body)).status, 400);
  assert.equal((await post('/compact-test/prompt', { text: '/compact' }, true)).status, 403);
  const response = await post('/compact-test/prompt', { text: ' /compact Keep the goal' });
  assert.equal(response.status, 200); assert.equal((await response.json()).operation, 'compact');
  const rejected = await post('/compact-test/prompt', { text: '/compact' }); assert.equal(rejected.status, 409); assert.equal((await rejected.json()).code, 'not-delivered');
  assert.equal((await post('/compact-test/prompt', { text: 'hello', mode: 'followUp' })).status, 409);
  // Reconnect independently to the SAME broker while maintenance runs.
  const { readdir, readFile } = await import('node:fs/promises');
  const name = (await readdir(path.join(directory, 'rpc'))).find(n => n.endsWith('.json'));
  probe = new PersistentRpc({ directory, descriptor: JSON.parse(await readFile(path.join(directory, 'rpc', name), 'utf8')) });
  await probe.ready();
  assert.equal((await probe.command('get_state')).brokerBusy, true);
  await pause(300);
  assert.equal((await probe.command('get_state')).brokerBusy, false);
  const commands = (await readFile(path.join(directory, 'commands'), 'utf8')).trim().split('\n');
  assert.equal(commands.filter(c => c === 'compact').length, 1); assert.ok(!commands.includes('prompt'));
  await probe.close(); probe = undefined;
 } finally {
  if (probe) { await probe.close().catch(() => {}); probe.detach(); }
  await service?.stop(); await rm(directory, { recursive: true, force: true });
 }
});
