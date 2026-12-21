import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHermesService, FEATURES } from '../hermes-adapter/service.mjs';
import { captureDeliveryIntent } from '../dashboard/public/agent-kind.js';
import { operationJournal } from '../hermes-adapter/state.mjs';
import { withGuide } from '../hermes-adapter/openui.mjs';

class Gateway extends EventEmitter {
 ready = true; profileId = 'profile'; calls = []; created = 0;
 contract = { capabilities: ['session-transcript-v1'], session_create: { sources: ['tui'], parameters: ['request_id', 'source', 'cwd'] } };
 snapshot = { session_id: 'session', running: true, execution_generation: 7, replay_epoch: 'native', last_sequence: 0, pending: [], prompts: [], info: { title: 'Native work', model: 'model' }, todo_state: { todos: [{ id: 'todo', content: 'Do real work', status: 'in_progress' }] } };
 async request(method, params) {
  this.calls.push({ method, params });
  if (method === 'session.create') { this.created++; return { ...this.snapshot, session_id: 'created' }; }
  if (method === 'session.resume') return { ...structuredClone(this.snapshot), session_id: params.session_id };
  if (method === 'session.list') return { sessions: [{ session_id: 'session', title: 'Native work', running: true }, { session_id: 'private', title: 'SECRET' }] };
  if (method === 'session.transcript') return { rows: [{ row_id: 1, role: 'user', content: 'Work' }, { row_id: 2, role: 'tool', content: 'Hidden from chat' }, { row_id: 3, role: 'assistant', content: [{ type: 'text', text: 'Result' }] }], next_cursor: null };
  if (method === 'subagent.list') return { subagents: [{ subagent_id: 'child', goal: 'Test it', model: 'worker-model', status: 'running', last_tool: 'terminal' }] };
  if (method === 'session.control.read') return { control: { goal: { title: 'Implement request' } } };
  if (method === 'prompt.submit') return { status: params.queued ? 'queued' : 'streaming' };
  if (method === 'session.steer') return { status: 'queued' };
  return {};
 }
 async stop() { this.ready = false; }
}
async function fixture(t) {
 const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-service-')); const root = path.join(home, 'work'); await mkdir(root);
 const gateway = new Gateway(); const directory = path.join(home, 'state');
 const service = await createHermesService({ gateway, directory, roots: [root], sharedSessions: ['session'] });
 t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
 return { home, root, gateway, service, directory };
}
test('dashboard default starts a canonical Hermes chat with the OpenUI guide', async t => {
 const { service, gateway } = await fixture(t);
 gateway.snapshot.running = false;
 const intent = captureDeliveryIntent(FEATURES, 'steer', undefined);
 const chat = await service.dispatch('streams', { action: 'create', idempotencyKey: randomUUID() }, randomUUID());
 const text = 'Build a dashboard';
 const id = randomUUID();
 const receipt = await service.dispatch('messages', { action: 'send', streamId: chat.id, id, text, ...intent }, randomUUID());
 assert.equal(receipt.accepted, true);
 assert.deepEqual(gateway.calls.filter(({ method }) => ['prompt.submit', 'session.steer'].includes(method)), [{ method: 'prompt.submit', params: {
  session_id: chat.id, text, api_text: withGuide(text), submission_id: id, queued: true,
 } }]);
});

test('canonical Hermes records only the user row named by a terminal receipt and restores it on restart', async t => {
 const { service, gateway, directory, root } = await fixture(t);
 const dispatch = (input, owner = service) => owner.dispatch('messages', { streamId: 'session', ...input }, randomUUID());
 await dispatch({ action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' });
 await dispatch({ action: 'read' });
 const send = (mode, extra = {}) => dispatch({ action: 'send', text: 'Do not guess a row', id: randomUUID(), mode, ...extra });
 assert.equal((await send('followUp')).deliveryStatus, 'follow-up-queued');
 assert.equal((await send('steer', { controlRef: 7 })).deliveryStatus, 'steer-queued');
 const emit = (sequence, data) => gateway.emit('event', { session_id: 'session', replay_epoch: 'native', seq: sequence, type: 'message.complete', payload: data });
 emit(1, { status: 'complete' });
 assert.equal((await dispatch({ action: 'read' })).messages[0].deliveryStatus, 'accepted', 'turn outcome alone does not identify a user message');
 emit(2, { status: 'complete', persisted_turn: { user_row_id: 1 } });
 assert.equal((await dispatch({ action: 'read' })).messages[0].deliveryStatus, 'incomplete', 'native todo remains open');
 emit(3, { status: 'error', persisted_turn: { user_row_id: 1 } });
 assert.equal((await dispatch({ action: 'read' })).messages[0].deliveryStatus, 'failed');
 await service.stop();
 const restarted = await createHermesService({ gateway: new Gateway(), directory, roots: [root], sharedSessions: ['session'] });
 try { assert.equal((await dispatch({ action: 'read' }, restarted)).messages[0].deliveryStatus, 'failed'); }
 finally { await restarted.stop(); }
});

test('canonical Voice follows the exact native submission to its committed final row', async t => {
 const { service, gateway } = await fixture(t);
 gateway.snapshot.running = false; gateway.snapshot.todo_state = { todos: [] };
 const ask = (cap, input) => service.dispatch(cap, input, randomUUID());
 const chat = await ask('streams', { action: 'create', idempotencyKey: randomUUID() });
 const id = randomUUID(), text = 'Was ist fertig?';
 const native = gateway.request.bind(gateway);
 const emit = (sequence, submissionId, userRows, admissionId = 'native-admission') => gateway.emit('event', {
  session_id: chat.id, replay_epoch: 'native', seq: sequence, type: 'message.complete', admission_id: admissionId, payload: {
   status: 'complete', text: 'Not authoritative', persisted_turn: { submission_id: submissionId, user_row_id: 1, user_row_ids: userRows, final_assistant_row_id: 3, complete: true },
  },
 });
 let beforeAck;
 gateway.request = async (method, params) => {
  if (method !== 'prompt.submit') return native(method, params);
  gateway.calls.push({ method, params });
  return { status: beforeAck?.(params) ?? 'queued', admission_id: 'native-admission', ref: { session_id: chat.id } };
 };
 const voice = { action: 'send', streamId: chat.id, id, text, responseStyle: 'voice-brief' };
 assert.equal((await ask('messages', { action: 'read', streamId: chat.id })).voiceAvailable, true);
 assert.deepEqual(await ask('messages', voice), { accepted: true, admissionId: id });
 await ask('messages', voice);
 const sends = gateway.calls.filter(({ method }) => method === 'prompt.submit');
 assert.equal(sends.length, 1);
 assert.equal(sends[0].params.text, text);
 assert.match(sends[0].params.api_text, /two short plain-text sentences/);
 const status = { action: 'submission-status', streamId: chat.id, id, runId: id, voice: true };
 emit(1, randomUUID(), [1]);
 emit(2, id, [1], 'wrong-native-admission');
 assert.deepEqual(await ask('messages', status), { status: 'pending' });
 assert.deepEqual(await ask('messages', { ...status, runId: randomUUID() }), { status: 'unavailable' });
 emit(3, id, [1]);
 assert.deepEqual(await ask('messages', status), { status: 'completed', messageId: '3', text: 'Result' });
 const mixed = randomUUID();
 await ask('messages', { ...voice, id: mixed }); emit(4, mixed, [1, 2]);
 assert.deepEqual(await ask('messages', { ...status, id: mixed, runId: mixed }), { status: 'unavailable' });
 const fast = randomUUID();
 beforeAck = params => { emit(5, params.submission_id, [1]); return 'terminal'; };
 await ask('messages', { ...voice, id: fast });
 assert.deepEqual(await ask('messages', { ...status, id: fast, runId: fast }), { status: 'completed', messageId: '3', text: 'Result' });
});

test('dashboard mode preserves genuine steering and unrelated transports', () => {
 assert.deepEqual(captureDeliveryIntent(FEATURES, 'steer', { busy: false, controlRef: 7 }), { mode: 'followUp' });
 for (const activity of [{ busy: true }, { busy: false, busyUnknown: true }, {}]) {
  assert.deepEqual(captureDeliveryIntent(FEATURES, 'steer', { ...activity, controlRef: 7 }), { mode: 'steer', controlRef: 7 });
 }
 assert.deepEqual(captureDeliveryIntent(FEATURES, 'idle', undefined), { mode: 'idle', controlRef: undefined });
 assert.deepEqual(captureDeliveryIntent(['run-control-v1'], 'steer', undefined), { mode: 'steer', controlRef: undefined });
 assert.deepEqual(captureDeliveryIntent(['pi'], 'steer', undefined), { mode: 'steer' });
});

test('explicit Hermes slash commands execute natively, show output and never become steer/model input', async t => {
 const { service, gateway } = await fixture(t);
 const ask = input => service.dispatch('messages', input, randomUUID());
 await ask({ action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' });
 const native = gateway.request.bind(gateway);
 gateway.request = async (method, params) => method === 'slash.exec' ? (gateway.calls.push({ method, params }), { output: 'Native command result' }) : native(method, params);
 const input = { action: 'send', streamId: 'session', id: randomUUID(), text: '/reload', mode: 'steer', controlRef: 0 };
 assert.deepEqual(await ask(input), { accepted: true, operation: 'command', output: 'Native command result' });
 assert.deepEqual(await ask(input), { accepted: true, operation: 'command', output: 'Native command result' });
 assert.equal(gateway.calls.filter(row => row.method === 'slash.exec').length, 1);
 const page = await ask({action:'read',streamId:'session'});
 assert.deepEqual(page.commands.map(row => [row.command,row.state]),[['reload','completed']]);
 assert.equal(gateway.calls.some(row => ['prompt.submit', 'session.steer'].includes(row.method)), false);
});

test('Hermes explicitly rejects idle admission without submitting, whether busy or idle', async t => {
 const { service, gateway } = await fixture(t);
 const ask = input => service.dispatch('messages', input, randomUUID());
 await ask({ action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' });
 for (const running of [true, false]) {
  gateway.snapshot.running = running;
  const send = { action: 'send', streamId: 'session', id: randomUUID(), text: 'When idle', mode: 'idle' };
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await ask(send), { refused: 'idle-unsupported' });
  assert.deepEqual(await ask({ action: 'submission-status', streamId: 'session', id: send.id }), { status: 'unknown' });
 }
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit' || c.method === 'session.steer').length, 0);
 const earlier = { action: 'send', streamId: 'session', id: randomUUID(), text: 'Previous follow-up', mode: 'followUp' };
 await ask(earlier);
 await assert.rejects(ask({ ...earlier, mode: 'idle' }), /prior submission requires reconciliation/);
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').length, 1);
 const submitted = gateway.calls.find(c => c.method === 'prompt.submit').params;
 assert.equal(submitted.text, 'Previous follow-up', 'stored row stays the typed text');
 assert.equal(submitted.api_text, withGuide('Previous follow-up'), 'model reads the dashboard guide');
});
test('uncertain prompt submit is not replayed and confirmed status is reusable', async t => {
 const { service, gateway } = await fixture(t);
 const ask = input => service.dispatch('messages', input, randomUUID());
 await ask({ action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' });
 const send = { action: 'send', streamId: 'session', id: randomUUID(), text: 'Once', mode: 'followUp' };
 const original = gateway.request.bind(gateway);
 gateway.request = async (method, params) => {
  if (method === 'prompt.submit') { gateway.calls.push({ method, params }); throw Error('lost ACK'); }
  return original(method, params);
 };
 await assert.rejects(ask(send), /lost ACK/);
 await assert.rejects(ask(send), /outcome unknown/);
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').length, 1);
 assert.equal((await ask({ action: 'submission-status', streamId: 'session', id: send.id })).status, 'unknown');
});
test('canonical reactions are connector metadata, shared history refused, and wake uses ordinary admission only', async t => {
 const {service,gateway,root}=await fixture(t);const ask=(cap,input)=>service.dispatch(cap,input,randomUUID());
 await ask('messages',{action:'sessions',operation:'set',sessionId:'session',status:'active'});
 await assert.rejects(ask('messages',{action:'react',streamId:'session',messageId:'3',emoji:'👍'}));
 const {id}=await ask('streams',{action:'create',cwd:root,idempotencyKey:randomUUID()});
 const react=(emoji)=>ask('messages',{action:'react',streamId:id,messageId:'3',emoji});
 assert.equal((await react('👍')).woke,false);
 await assert.rejects(react('🤔'),'busy native session cannot be woken');
 gateway.snapshot.running=false;
 assert.equal((await react('🤔')).woke,true);
 assert.equal((await react('🤔')).changed,false);
 const page=await ask('messages',{action:'read',streamId:id});
 assert.deepEqual(page.messages.find(m=>m.id==='3').reactions.map(r=>r.emoji),['👍','🤔']);
 const calls=gateway.calls.filter(c=>c.method==='prompt.submit');assert.equal(calls.length,1);
 assert.equal(calls[0].params.queued,false);assert.match(calls[0].params.text,/Result/);
 assert.equal(gateway.calls.some(c=>['message.react','session.steer','session.interrupt'].includes(c.method)),false);
});
test('canonical reaction rechecks native busy state immediately before admission', async t => {
 const {service,gateway,root}=await fixture(t);const ask=(cap,input)=>service.dispatch(cap,input,randomUUID());
 const {id}=await ask('streams',{action:'create',cwd:root,idempotencyKey:randomUUID()});
 const request=gateway.request.bind(gateway);let checks=0;
 gateway.request=async(method,params)=>{
  if(method==='session.resume'){checks++;return {...gateway.snapshot,session_id:id,running:checks>1};}
  return request(method,params);
 };
 const result=await ask('messages',{action:'react',streamId:id,messageId:'3',emoji:'🤔'});
 assert.equal(result.deliveryUnknown,true);assert.equal(checks,2);
 assert.equal(gateway.calls.some(c=>c.method==='prompt.submit'),false,'racing native turn never gets a queued reaction');
});
test('Hermes explicit selection, quiet bounded history, real todo/tool/subagent board and scoped generation controls', async t => {
 const { service, gateway } = await fixture(t);
 const ask = (capability, input, key = randomUUID()) => service.dispatch(capability, input, key);
 const catalog = await ask('messages', { action: 'sessions', operation: 'list' });
 assert.deepEqual(catalog.sessions.map(s => s.id), ['session']); assert.ok(!JSON.stringify(catalog).includes('SECRET'));
 await assert.rejects(ask('messages', { action: 'read', streamId: 'session' }));
 await assert.rejects(ask('messages', { action: 'sessions', operation: 'set', sessionId: 'private', status: 'active' }));
 await ask('messages', { action: 'sessions', operation: 'preview', sessionId: 'session' }); assert.equal(gateway.calls.some(c => c.method === 'session.resume'), false, 'preview does not attach or adopt');
 await ask('messages', { action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' });
 const page = await ask('messages', { action: 'read', streamId: 'session' }); assert.deepEqual(page.messages.map(row => row.role), ['user', 'assistant']);
 const emit = (seq, type, payload) => gateway.emit('event', { session_id: 'session', replay_epoch: 'native', execution_generation: 7, seq, type, payload });
 emit(1, 'tool.start', { tool_id: 'call', name: 'terminal', args: { command: 'npm test' } });
 emit(2, 'tool.complete', { tool_id: 'call', is_error: false, result_text: 'Tests pass' });
 let board = await ask('messages', { action: 'work', streamId: 'session' });
 assert.equal(board.records[0].goal, 'Implement request'); assert.equal(board.records[0].tasks[0].state, 'running');
 assert.equal(board.records.find(r => r.source === 'turn').tasks[0].state, 'completed'); assert.equal(board.records.find(r => r.source === 'subagent').goal, 'Test it');
 const step = await ask('messages', { action: 'work-step', streamId: 'session', callId: 'call' });
 assert.equal(step.output, 'Tests pass'); assert.match(step.input, /npm test/);
 const submission = randomUUID(); const follow = { action: 'send', streamId: 'session', id: submission, text: 'Next', mode: 'followUp' };
 await ask('messages', follow); await ask('messages', follow); assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').length, 1);
 assert.equal(gateway.calls.find(c => c.method === 'prompt.submit').params.queued, true);
 await assert.rejects(ask('messages', { ...follow, text: 'different' }));
 await ask('messages', { action: 'send', streamId: 'session', id: randomUUID(), text: 'Correct course', mode: 'steer', controlRef: 7 });
 assert.equal(gateway.calls.find(c => c.method === 'session.steer').params.execution_generation, 7);
 for (const controlRef of [undefined, 6, 8]) {
  await assert.rejects(ask('messages', { action: 'send', streamId: 'session', id: randomUUID(), text: 'Stale steer', mode: 'steer', controlRef }), /steering/);
  await assert.rejects(ask('messages', { action: 'stop', streamId: 'session', controlRef }));
 }
 assert.equal(gateway.calls.filter(c => c.method === 'session.steer').length, 1);
 assert.equal(gateway.calls.filter(c => c.method === 'session.interrupt').length, 0);
 emit(3, 'approval.request', { prompt_id: 'approve', choices: ['allow_once', 'deny'], command: 'dangerous', execution_generation: 7 });
 const dialog = (await ask('messages', { action: 'read', streamId: 'session' })).dialogs[0]; assert.equal(dialog.generation, 7);
 await assert.rejects(ask('messages', { action: 'dialog-answer', streamId: 'session', id: 'approve', generation: 6, answer: { value: 'allow_once' } }));
 await ask('messages', { action: 'dialog-answer', streamId: 'session', id: 'approve', generation: 7, answer: { value: 'allow_once' } });
 assert.deepEqual(gateway.calls.find(c => c.method === 'approval.respond').params, { session_id: 'session', execution_generation: 7, prompt_id: 'approve', choice: 'allow_once' });
 emit(4, 'message.complete', { status: 'completed' }); board = await ask('messages', { action: 'work', streamId: 'session' });
 const submitsBefore = gateway.calls.filter(c => c.method === 'prompt.submit').length;
 await assert.rejects(ask('messages', { action: 'send', streamId: 'session', id: randomUUID(), text: 'Late steering', mode: 'steer', controlRef: 7 }), /steering/);
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').length, submitsBefore, 'an idle steer never becomes a new prompt');
 assert.equal(board.records[0].tasks[0].state, 'running', 'turn ending cannot mark an open plan complete'); assert.match(board.records[0].runtime, /Idle; plan still open/);
 const log = await ask('messages', { action: 'changes', streamId: 'session', since: 0 }); assert.ok(log.events.some(event => event.kind === 'tool.status'));
});
test('Hermes create receipts survive service restart; roots reject traversal and symlink escape', async t => {
 const { service, gateway, directory, root, home } = await fixture(t); await symlink(home, path.join(root, 'escape'));
 const input = { action: 'create', idempotencyKey: randomUUID(), projectId: null, cwd: root };
 const result = await service.dispatch('streams', input); assert.equal(result.id, 'created'); assert.equal(gateway.created, 1);
 await assert.rejects(service.dispatch('streams', { ...input, idempotencyKey: randomUUID(), cwd: home }));
 await assert.rejects(service.dispatch('streams', { ...input, idempotencyKey: randomUUID(), cwd: path.join(root, 'escape') }));
 const second = await createHermesService({ gateway, directory, roots: [root] });
 try { assert.equal((await second.dispatch('streams', input)).id, 'created'); assert.equal(gateway.created, 1); }
 finally { await second.stop(); }
});
test('reconnect cannot serve requests before persisted profile validation settles', async t => {
 const { service, gateway } = await fixture(t);
 const before = gateway.calls.length;
 gateway.profileId = 'different-profile'; gateway.ready = true; gateway.emit('ready');
 await assert.rejects(service.dispatch('streams', { action: 'create', idempotencyKey: randomUUID() }, randomUUID()), /profile/i);
 await assert.rejects(service.dispatch('messages', { action: 'read', streamId: 'session' }, randomUUID()), /profile/i);
 assert.equal(gateway.calls.length, before, 'no native request races past the identity fence');
});
test('uncertain non-idempotent operation remains fenced after restart', async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-journal-')); t.after(() => rm(home, { recursive: true, force: true }));
 const journal = await operationJournal(home); const key = randomUUID(); let calls = 0;
 await assert.rejects(journal.run(key, { method: 'session.steer' }, () => { calls++; throw Error('lost ACK'); }));
 const reopened = await operationJournal(home); await assert.rejects(reopened.run(key, { method: 'session.steer' }, () => { calls++; })); assert.equal(calls, 1);
});
