import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { HermesRunsHttp } from '../hermes-adapter/runs-http.mjs';
import { createRunsService } from '../hermes-adapter/runs-service.mjs';

// Real TCP/HTTP fault injection, no Hermes daemon or dangerous command needed.
async function fixture(t) {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'hermes-faults-'));
 const state = { sessions: new Map(), runs: new Map(), admissions: 0, approvals: [], streams: [], loseAdmission: false, loseApproval: false, dropEvents: false };
 const key = 'fixture_only_native_fault_test_key';
 const flags = { runs_idempotency: { durable: true }, ...Object.fromEntries(['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'run_steer', 'run_approval_response', 'session_resources'].map(name => [name, true])) };
 const server = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer ' + key);
  let body; if (req.method === 'POST') { let raw = ''; for await (const bytes of req) raw += bytes; body = JSON.parse(raw); }
  const route = req.url.slice('/p/test'.length), out = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  if (route === '/v1/capabilities') return out({ features: flags });
  if (route === '/api/sessions') { state.sessions.set(body.id, { id: body.id, title: body.title }); return out({ session: state.sessions.get(body.id) }); }
  if (route.startsWith('/api/sessions/')) {
   const id = route.split('/')[3];
   return out(route.includes('/messages?') ? { data: [] } : { session: state.sessions.get(id) });
  }
  if (route === '/v1/runs') {
   state.admissions++;
   const run_id = 'run_' + randomUUID().replaceAll('-', '');
   state.runs.set(run_id, { run_id, session_id: body.session_id, status: 'running' });
   if (state.loseAdmission) { req.socket.destroy(); return; }
   return out({ run_id, status: 'queued' });
  }
  const run = state.runs.get(route.split('/')[3]);
  if (route.endsWith('/events')) {
   state.streams.push(res); res.writeHead(200, { 'content-type': 'text/event-stream' });
   res.write('data: ' + JSON.stringify({ event: 'message.delta', run_id: run.run_id, seq: 0, delta: 'native progress' }) + '\n\n');
   if (state.dropEvents) setImmediate(() => res.destroy());
   return;
  }
  if (route.endsWith('/approval')) {
   state.approvals.push({ run_id: run.run_id, ...body });
   // Simulates the native waiter consuming the exact prompt before ACK loss.
   delete run.approval; run.status = 'running';
   if (state.loseApproval) { req.socket.destroy(); return; }
   return out({ run_id: run.run_id, resolved: 1 });
  }
  return out(run);
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const nativeUrl = `http://127.0.0.1:${server.address().port}/p/test`;
 let service;
 async function start() { service = await createRunsService({ api: new HermesRunsHttp({ url: nativeUrl, key, timeoutMs: 2000 }), nativeUrl, directory }); }
 await start();
 t.after(async () => { await service.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
 const dispatch = (input, operation = randomUUID()) => service.dispatch('messages', input, operation);
 return { state, get service() { return service; }, dispatch,
  async create() { return (await service.dispatch('streams', { action: 'create', idempotencyKey: randomUUID() }, randomUUID())).id; },
  async restart() { await service.stop(); await start(); },
 };
}

test('lost native admission ACK across real TCP stays fenced across connector restart and new identities', async t => {
 const f = await fixture(t), id = await f.create(); f.state.loseAdmission = true;
 const input = { action: 'send', streamId: id, id: randomUUID(), text: 'only once' };
 await assert.rejects(f.dispatch(input)); assert.equal(f.state.admissions, 1);
 await f.restart(); f.state.loseAdmission = false;
 await assert.rejects(f.dispatch(input));
 await assert.rejects(f.dispatch({ ...input, id: randomUUID() }));
 assert.equal(f.state.admissions, 1, 'accepted native execution cannot be duplicated by changing UUID');
 const view = await f.dispatch({ action: 'read', streamId: id });
 assert.equal(view.readOnly, true); assert.equal(view.busyUnknown, true);
});

test('two competing same-session submissions admit exactly one; concurrent same UUID reuses receipt', async t => {
 const f = await fixture(t), id = await f.create();
 const input = { action: 'send', streamId: id, id: randomUUID(), text: 'one turn' };
 const duplicates = await Promise.all([f.dispatch(input), f.dispatch(input)]);
 assert.equal(duplicates[0].admissionId, duplicates[1].admissionId); assert.equal(f.state.admissions, 1);
 await assert.rejects(f.dispatch({ ...input, id: randomUUID(), text: 'competing writer' }));
 assert.equal(f.state.admissions, 1);
 // With an idle new session, truly concurrent distinct IDs still serialize safely.
 const second = await f.create();
 const outcomes = await Promise.allSettled([1, 2].map(n => f.dispatch({ ...input, streamId: second, id: randomUUID(), text: String(n) })));
 assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
 assert.equal(f.state.admissions, 2);
});

test('SSE socket death marks unknown observation, without ending work, reconnect loops or prompt replay', async t => {
 const f = await fixture(t), id = await f.create(); f.state.dropEvents = true;
 let resolveReset; const reset = new Promise(resolve => { resolveReset = resolve; });
 const unsubscribe = f.service.log.subscribe(event => { if (event.kind === 'history.reset') resolveReset(); });
 try {
  await f.dispatch({ action: 'send', streamId: id, id: randomUUID(), text: 'observe transport loss' });
  await Promise.race([reset, new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('No stream loss signal')), 3000); timer.unref(); })]);
  const view = await f.dispatch({ action: 'read', streamId: id });
  assert.equal(view.busy, true); assert.equal(view.stale, true);
  const board = await f.dispatch({ action: 'work', streamId: id });
  assert.match(board.records[0].runtime, /disconnected.*unknown/i);
  assert.equal(f.state.admissions, 1); assert.equal(f.state.streams.length, 1);
 } finally { unsubscribe(); }
});

test('approval consumes only exact run/request and lost ACK cannot consume the next prompt', async t => {
 const f = await fixture(t), id = await f.create();
 const receipt = await f.dispatch({ action: 'send', streamId: id, id: randomUUID(), text: 'controlled approval fixture' });
 const run = f.state.runs.get(receipt.admissionId);
 run.status = 'waiting_for_approval'; run.approval = { request_id: 'prompt-1', command: 'harmless simulated command', choices: ['once', 'deny'] };
 const answer = { action: 'dialog-answer', streamId: id, id: 'prompt-1', generation: run.run_id, answer: { value: 'once' } };
 await assert.rejects(f.dispatch({ ...answer, generation: 'run_' + '0'.repeat(32) }));
 await assert.rejects(f.dispatch({ ...answer, answer: { value: 'always' } }));
 assert.equal(f.state.approvals.length, 0);
 const operation = randomUUID(); f.state.loseApproval = true;
 await assert.rejects(f.dispatch(answer, operation));
 assert.equal(f.state.approvals.length, 1);
 run.approval = { request_id: 'prompt-2', command: 'next harmless simulated command', choices: ['once', 'deny'] }; run.status = 'waiting_for_approval';
 await assert.rejects(f.dispatch(answer, operation));
 await assert.rejects(f.dispatch({ ...answer, id: 'prompt-2' }, operation), /identity conflict/);
 assert.equal(f.state.approvals.length, 1, 'lost approval ACK never consumes a different request');
});
