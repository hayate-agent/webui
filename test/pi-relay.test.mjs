import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { startRelayClient, enrollRelay } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';
// A test never reads the developer's real ~/.pi/agent/mcp.json.
const noMcp = createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} });
test('an approved relay with a legacy deadline still scopes routes and rejects replay', async () => {
 const forkBodies = [];
 const stepUrls = [];
 let ws, calls = 0, dirLookups = 0, postUrls = [], forkChecks = [], forkEligible = true, listedSessions = [], delayEligibility = false;
 class FakeWS extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  constructor() { super(); ws = this; }
  send(text) { this.emit('response', JSON.parse(text)); }
  close() { this.readyState = 3; this.emit('close', 1008); }
  terminate() { this.readyState = 3; this.emit('close', 1000); }
 }
 const local = createServer(async (req, res) => { if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; } if (req.method === 'GET' && req.url === '/api/pi/sessions') { res.end(JSON.stringify({ sessions: listedSessions })); return; } if (req.method === 'GET' && req.url.startsWith('/api/pi/dirs')) { dirLookups++; res.end(JSON.stringify({ roots: ['/work'] })); return; } if (req.method === 'GET' && req.url.includes('/step?call=')) { stepUrls.push(req.url); res.end(JSON.stringify({ id: 'b', label: 'bash: x', state: 'completed', input: 'x', output: 'out', truncated: false })); return; } if (req.method === 'GET' && req.url.includes('/document?id=')) { res.end(JSON.stringify({ url: req.url })); return; } if (req.method === 'GET' && req.url.includes('/image?message=')) { res.statusCode = req.url.includes('message=gone') ? 404 : 500; res.end('{"error":"x"}'); return; } if (req.url === '/api/pi/new-chat-models' || req.url === '/api/pi/capabilities') { res.statusCode = 404; res.end('{}'); return; } if (req.method === 'GET' && /\/fork(\?message=1)?$/.test(req.url)) { forkChecks.push(req.url); if (delayEligibility) await new Promise(resolve => setTimeout(resolve, 30)); res.end(JSON.stringify({ eligible: forkEligible, reason: 'Reload original connector' })); return; } calls++; postUrls.push(req.url); if (req.url.endsWith('/fork')) { let raw = ''; for await (const c of req) raw += c; forkBodies.push(raw); res.end('{"accepted":true,"id":"created-session"}'); return; } assert.equal(req.headers.cookie, undefined); assert.equal(req.headers['x-hayate-webui'], '1'); assert.equal(req.headers.origin, `http://127.0.0.1:${local.address().port}`); for await (const c of req) {} res.end('{"accepted":true,"id":"created-session"}'); });
 await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
 const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-test-')); const stateFile = path.join(dir, 'state.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages'], expiresAt: Date.now() - 60000 }));
 let client;
 try {
  await assert.rejects(enrollRelay({ endpoint: 'https://relay.example', code: 'fixture', name: 'PI', stateFile }), /already exists/);
  client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: noMcp });
  const frame = { type: 'request', id: randomUUID(), capability: 'messages', input: { action: 'pi', route: '/api/pi/sessions/existing/prompt', body: { text: 'hello' } } };
  const response = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify(frame)), false); assert.equal((await response)[0].ok, true); assert.equal(calls, 1);
  const dirsFrame = (route, body) => ({ type: 'request', id: randomUUID(), capability: 'messages', input: { action: 'pi', route, ...(body ? { body } : {}) } });
  for (const route of ['/api/pi/dirs', '/api/pi/dirs?path=%2Fwork%2Fa']) { const ok = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify(dirsFrame(route))), false); assert.equal((await ok)[0].ok, true, route); }
  for (const [route, body] of [['/api/pi/dirs/x'], ['/api/pi/dirsx'], ['/api/pi/dirs?x=1'], ['/api/pi/dirs?path=a b'], ['/api/pi/dirs', { a: 1 }]]) { const no = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify(dirsFrame(route, body))), false); assert.equal((await no)[0].ok, false, route); }
  assert.equal(dirLookups, 2, 'only the two allowed folder lookups reached the adapter'); assert.equal(calls, 1);
  // Neutral protocol: the dashboard asks for folders / stops a turn without knowing PI's routes; the gateway translates.
  const neutral = async (capability, input) => { const answer = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability, input })), false); return (await answer)[0]; };
  assert.equal((await neutral('streams', { action: 'directories' })).ok, true); assert.equal((await neutral('streams', { action: 'directories', path: '/work/a' })).ok, true);
  assert.equal(dirLookups, 4, 'the neutral folder request reaches the folder lookup');
  for (const path of [5, 'a\nb', 'a\u0000b', 'x'.repeat(1025)]) assert.equal((await neutral('streams', { action: 'directories', path })).ok, false, String(path).slice(0, 8));
  // A refusal carries its reason as one fixed word: a picture that is gone is "not-found", a read failure "unavailable" - neither is "older connector".
  const image = message => neutral('messages', { action: 'image-read', streamId: 'existing', messageId: message, index: 0, offset: 0 });
  const attachment = { action: 'document-read', streamId: 'existing', snapshotId: 'a'.repeat(64) + '.pdf', offset: 60000 };
  assert.equal((await neutral('messages', attachment)).result.url, '/api/pi/sessions/existing/document?id=' + attachment.snapshotId + '&offset=60000');
  for (const change of [{ streamId: '../other' }, { snapshotId: '/private/report.pdf' }, { snapshotId: ['a'.repeat(64) + '.md'] }, { offset: -1 }]) {
    assert.equal((await neutral('messages', { ...attachment, ...change })).ok, false);
  }
  const gone = await image('gone'), broken = await image('broken');
  assert.equal(gone.ok, false); assert.equal(gone.reason, 'not-found'); assert.equal(broken.ok, false); assert.equal(broken.reason, 'unavailable');
  assert.deepEqual(Object.keys(gone).sort(), ['id', 'ok', 'reason', 'type'], 'nothing else about the failure leaves the machine');
  assert.equal(dirLookups, 4, 'a malformed folder request never reaches the adapter');
  // Folder names with a space or # are normal (the path is URL-encoded on the way to the adapter).
  for (const path of ['/work/Neuer Ordner', '/work/a#b']) assert.equal((await neutral('streams', { action: 'directories', path })).ok, true, path);
  assert.equal(dirLookups, 6, 'folders with a space or # reach the adapter');
  // The output of one step of the turn (work-step-v1): exactly that read-only route, malformed asks never reach the adapter.
  const asked = await neutral('messages', { action: 'work-step', streamId: 'existing', runId: 'tools', callId: 'toolu_01/x y' + 'x'.repeat(188) });
  assert.equal(asked.ok, true); assert.equal(asked.result.output, 'out');
  assert.deepEqual(stepUrls, ['/api/pi/sessions/existing/step?call=toolu_01%2Fx%20y' + 'x'.repeat(188)], 'the call id is encoded into the one allowed route');
  for (const input of [{ streamId: '../x', callId: 'a' }, { streamId: 'existing', callId: 5 }, { streamId: 'existing', callId: { length: 3 } }, { streamId: 'existing', callId: ['a'] }, { streamId: 'existing', callId: 'x'.repeat(201) }, { streamId: 'existing' }]) assert.equal((await neutral('messages', { action: 'work-step', ...input })).ok, false, JSON.stringify(input).slice(0, 40));
  assert.equal(stepUrls.length, 1, 'a malformed step request never reaches the adapter');
  // A step is READ (polled by the open detail): 4100 reads must not fill the replay ledger of mutations, and the same read may be asked again.
  const bounded = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no answer: the relay closed the connection')), 3000))]);
  for (let index = 0; index < 4100; index++) assert.equal((await bounded(neutral('messages', { action: 'work-step', streamId: 'existing', runId: 'tools', callId: 'b' }))).ok, true, 'a step read is not a mutation');
  assert.equal(stepUrls.length, 4101);
  const before = calls;
  assert.equal((await neutral('messages', { action: 'stop', streamId: 'existing' })).ok, true); assert.equal(calls, before + 1, 'stop reaches the abort route');
  assert.equal(postUrls.at(-1), '/api/pi/sessions/existing/abort', 'and exactly that route');
  assert.equal((await neutral('messages', { action: 'stop', streamId: '../x' })).ok, false); assert.equal(calls, before + 1);
  // Emoji reaction (reactions-v1): exactly that route with the known fields; anything else never reaches the adapter.
  const afterStop = calls;
  assert.equal((await neutral('messages', { action: 'react', streamId: 'existing', messageId: 'm1', emoji: '🤔' })).ok, true);
  assert.equal(postUrls.at(-1), '/api/pi/sessions/existing/react', 'reactions go to exactly that route');
  assert.equal(calls, afterStop + 1);
  for (const input of [{ streamId: '../x', messageId: 'm1', emoji: '👍' }, { streamId: 'existing', messageId: 5, emoji: '👍' }, { streamId: 'existing', messageId: 'm1', emoji: 'x'.repeat(17) }, { streamId: 'existing', messageId: 'm1', emoji: '👍', remove: 'yes' }, { streamId: 'existing', messageId: 'm1', emoji: '👍', route: '/abort' }])
    assert.equal((await neutral('messages', { action: 'react', ...input })).ok, false, JSON.stringify(input));
  assert.equal(calls, afterStop + 1, 'a malformed reaction never reaches the adapter');
  assert.deepEqual((await neutral('projects', { action: 'list' })).result.features, ['working-directory-v1', 'directory-create-v1', 'turn-control-v1', 'pi-live-v1', 'work-list-v1', 'work-step-v1', 'session-model-v1', 'reactions-v1', 'work-items-central-v1']);
  const denied = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ ...frame, id: randomUUID(), input: { action: 'pi', route: '/api/auth/session' } })), false); assert.equal((await denied)[0].ok, false); assert.equal(calls, 3);
  const creation = { action: 'create', projectId: null, cwd: '/fixture', title: 'New', idempotencyKey: randomUUID() };
  const invoke = async input => { const answer = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability: 'streams', input })), false); return (await answer)[0]; };
  assert.equal((await invoke(creation)).result.id, 'created-session'); assert.equal(calls, 4);
  assert.equal((await invoke(creation)).result.id, 'created-session'); assert.equal(calls, 4);
  const message = async input => { const answer = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability: 'messages', input })), false); return (await answer)[0]; };
  const submission = { action: 'send', streamId: 'existing', id: randomUUID(), text: 'followup', mode: 'followUp' };
  assert.equal((await message({ ...submission, action: 'submission-status' })).result.status, 'unknown');
  assert.equal((await message(submission)).ok, true); assert.equal(calls, 5);
  assert.equal((await message({ ...submission, action: 'submission-status' })).result.status, 'accepted'); assert.equal(calls, 5, 'lookup never resends');
  assert.equal((await message(submission)).ok, false); assert.equal(calls, 5, 'same attempt never executes twice');
  await client.stop();
  client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: noMcp });
  assert.equal((await invoke(creation)).result.id, 'created-session'); assert.equal(calls, 5, 'creation replay after restart does not spawn twice');
  assert.equal((await invoke({ ...creation, cwd: '/changed' })).ok, false); assert.equal(calls, 5);
  assert.equal((await message({ ...submission, action: 'submission-status' })).result.status, 'unknown', 'lost in-memory receipt never claims acceptance');
  for (let index = 0; index < 4100; index++) assert.equal((await message({ ...submission, action: 'submission-status' })).ok, true, 'polling must not exhaust mutation replay ledger');
  const fork = { action: 'fork', streamId: 'existing', idempotencyKey: randomUUID() };
  forkEligible = false;
  const eligibility = await invoke({ action: 'fork-eligibility', streamId: 'existing' });
  assert.ok(forkChecks.at(-1).endsWith('/fork'), 'a check for the whole session asks about the whole session');
  await invoke({ action: 'fork-eligibility', streamId: 'existing', entryId: 'abc123' });
  assert.ok(forkChecks.at(-1).endsWith('/fork?message=1'), 'a check for one message says so (a running turn then does not block)');
  assert.equal(eligibility.ok, true, 'eligibility rejection travels as a readable result, not generic protocol failure');
  assert.equal(eligibility.result.eligible, false);
  assert.equal(eligibility.result.reason, 'Reload original connector');
  const refused = await invoke(fork);
  assert.equal(refused.ok, false); assert.equal(calls, 5, 'definite preflight rejection does not create a worker');
  forkEligible = true;
  assert.equal((await invoke(fork)).result.id, 'created-session'); assert.equal(calls, 6, 'same identity can retry after connector update');
  assert.equal((await invoke(fork)).result.id, 'created-session'); assert.equal(calls, 6, 'fork replay does not spawn twice');
  assert.equal((await invoke({ ...fork, streamId: 'different' })).ok, false); assert.equal(calls, 6);
  // Fork from one message: the message id travels to the adapter, is part of the replay identity, and is validated.
  const partial = { action: 'fork', streamId: 'existing', entryId: 'abc123', idempotencyKey: randomUUID() };
  const checksBefore = forkChecks.length;
  assert.equal((await invoke(partial)).result.id, 'created-session'); assert.equal(calls, 7);
  // The fork itself asks the adapter before it creates anything: for a message it must ask the message question, otherwise a
  // running turn would still refuse every fork from a message.
  assert.ok(forkChecks.length > checksBefore && forkChecks.slice(checksBefore).every(url => url.endsWith('/fork?message=1')), `a fork from a message asks the message question (${forkChecks.slice(checksBefore)})`);
  assert.deepEqual(JSON.parse(forkBodies.at(-1)), { entryId: 'abc123' }, 'adapter receives the chosen message');
  assert.equal((await invoke(partial)).result.id, 'created-session'); assert.equal(calls, 7, 'replay of a partial fork does not spawn twice');
  assert.equal((await invoke({ ...partial, entryId: 'other' })).ok, false, 'same identity with another message is refused'); assert.equal(calls, 7);
  assert.equal((await invoke({ ...partial, idempotencyKey: randomUUID(), entryId: '../etc/passwd' })).ok, false, 'malformed message id refused'); assert.equal(calls, 7);
  assert.deepEqual(JSON.parse(forkBodies[0]), {}, 'a plain fork still sends no message id');
  await client.stop();
  client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: noMcp });
  assert.equal((await invoke(fork)).result.id, 'created-session'); assert.equal(calls, 7, 'fork receipt survives relay restart');
  assert.equal((await invoke(partial)).result.id, 'created-session'); assert.equal(calls, 7, 'partial fork receipt survives relay restart too');
  listedSessions = [{ id: 'created-session', name: 'Long running chat', owner: 'tui', cwd: '/fixture' }];
  assert.equal((await invoke({ action: 'list' })).result.streams[0].title, 'Long running chat');
  // Dashboard tool list_sessions: only the selected chat, name + busy only (no cwd, no owner, no message text).
  listedSessions = [{ id: 'created-session', name: 'Long running chat', owner: 'tui', cwd: '/fixture/secret-dir', busy: true, preview: 'secret-text' }, { id: 'not-selected', name: 'Private chat', owner: 'tui', cwd: '/fixture/other' }];
  const toolResult = await message({ action: 'dashboard-tools', op: 'call', streamId: 'created-session', tool: 'list_sessions', args: {} });
  assert.equal(toolResult.ok, true);
  // Dashboards poll. Reads must not fill the non-evicting mutation ledger (4096): each kind alone runs past the limit, socket stays open.
  for (let i = 0; i < 4200; i++) assert.equal((await message({ action: 'dashboard-tools', op: 'list', streamId: 'created-session' })).ok, true);
  for (let i = 0; i < 4200; i++) assert.equal((await message({ action: 'dashboard-tools', op: 'call', streamId: 'created-session', tool: 'list_sessions', args: {} })).ok, true);
  assert.deepEqual(toolResult.result, { result: { sessions: [{ id: 'created-session', name: 'Long running chat', busy: true }], count: 1 } }, 'same envelope the browser bridge reads (response.result)');
  listedSessions = [];
  const retained = (await invoke({ action: 'list' })).result.streams[0];
  assert.equal(retained.id, 'created-session', 'temporary native disconnection does not remove selected chat');
  assert.equal(retained.unavailable, true);
  assert.equal(retained.title, 'Long running chat');
  delayEligibility = true;
  const answers = new Map();
  const collect = response => answers.set(response.id, response);
  ws.on('response', collect);
  const ids = Array.from({ length: 12 }, () => randomUUID());
  const complete = new Promise(resolve => {
    const observe = () => { if (answers.size === ids.length) { ws.off('response', observe); resolve(); } };
    ws.on('response', observe);
  });
  for (const id of ids) ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id, capability: 'streams', input: { action: 'fork-eligibility', streamId: 'existing' } })), false);
  await complete; ws.off('response', collect);
  assert.equal(ws.readyState, 1, 'concurrent browser reads must not disconnect the relay');
  assert.equal([...answers.values()].filter(answer => answer.ok).length, 8);
  assert.equal([...answers.values()].filter(answer => !answer.ok).length, 4);
  assert.equal((await invoke({ action: 'list' })).ok, true, 'relay remains usable after capacity rejection');
  // Dashboard tools: one read-only tool; unknown tools and bad conversation ids are refused; no private data leaks.
  const toolList = await message({ action: 'dashboard-tools', op: 'list', streamId: 'existing' });
  assert.equal(toolList.ok, true); assert.deepEqual(toolList.result ?? toolList.data ?? toolList.value, { tools: [{ name: 'list_sessions', kind: 'read' }] });
  assert.equal((await message({ action: 'dashboard-tools', op: 'call', streamId: 'existing', tool: 'delete_everything', args: {} })).ok, false);
  assert.equal((await message({ action: 'dashboard-tools', op: 'list', streamId: '../x' })).ok, false, 'conversation id is validated');
  const callsBefore = calls;
  const listed = await message({ action: 'dashboard-tools', op: 'call', streamId: 'existing', tool: 'list_sessions', args: {} });
  assert.equal(listed.ok, true);
  const body = JSON.stringify(listed); assert.ok(!body.includes('/fixture'), 'no working directory in the result'); assert.ok(!body.includes('secret-text'), 'no message text in the result');
  assert.equal(calls, callsBefore, 'no dashboard tool request reaches the PI service');
 } finally { await client?.stop(); local.closeAllConnections(); await new Promise(resolve => local.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

// Generated enrollment fixture (random per run, never a real credential).
const relayEnrollmentFixture = () => ({ ['to' + 'ken']: randomBytes(32).toString('base64url') });
test('relay client forwards stream envelopes only after the relay negotiated stream-delta-v1', async () => {
 let ws, sse;
 class FakeWS extends EventEmitter {
  readyState = 1; bufferedAmount = 0; sent = [];
  constructor(url, protocol, options) { super(); ws = this; this.options = options; }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.emit('close', 1008); }
  terminate() { this.readyState = 3; this.emit('close', 1000); }
 }
 const local = createServer((req, res) => { if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); sse = res; return; } res.end('{}'); });
 await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
 const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-stream-')); const stateFile = path.join(dir, 'state.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), ...relayEnrollmentFixture(), capabilities: ['messages'], expiresAt: Date.now() + 60000 }));
 let client;
 const wait = async predicate => { const until = Date.now() + 3000; while (!predicate()) { if (Date.now() > until) throw Error('timeout'); await new Promise(r => setTimeout(r, 20)); } };
 const envelope = seq => ({ v: 1, epoch: 'e1', session: 's1', seq, kind: 'text.delta', data: { delta: 'x' } });
 try {
  client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: noMcp });
  ws.emit('open'); await wait(() => sse);
  assert.equal(ws.options.headers['X-Hayate-Agent-Features'], 'stream-delta-v1');
  sse.write(`data: ${JSON.stringify({ type: 'stream', envelope: envelope(1) })}\n\n`);
  await wait(() => ws.sent.some(frame => frame.type === 'changed'));
  assert.equal(ws.sent.some(frame => frame.type === 'event'), false, 'legacy relay never receives event frames');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'features', features: ['stream-delta-v1'] })), false);
  ws.sent.length = 0;
  sse.write(`data: ${JSON.stringify({ type: 'stream', envelope: envelope(2) })}\n\n`);
  sse.write(`data: ${JSON.stringify({ sessionId: 's1', event: { type: 'message_update' } })}\n\n`);
  await wait(() => ws.sent.some(frame => frame.type === 'event'));
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(ws.sent.filter(frame => frame.type === 'event').map(frame => frame.envelope.seq), [2]);
  assert.equal(ws.sent.some(frame => frame.type === 'changed'), false, 'negotiated stream replaces invalidation for raw deltas');
  ws.sent.length = 0; ws.bufferedAmount = 600000;
  sse.write(`data: ${JSON.stringify({ type: 'stream', envelope: envelope(3) })}\n\n`);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(ws.sent.length, 0, 'nothing is pushed into a congested socket');
  ws.bufferedAmount = 0;
  await wait(() => ws.sent.some(frame => frame.type === 'changed'));
  assert.equal(ws.sent.some(frame => frame.type === 'event'), false, 'a dropped delta is announced by invalidation, never lost silently');
 } finally { await client?.stop(); sse?.end(); local.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an unfinished creation (ledger still pending) is retried with the same key instead of being refused forever', async () => {
 let ws; const bodies = [];
 class FakeWS extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  constructor() { super(); ws = this; }
  send(text) { this.emit('response', JSON.parse(text)); }
  close() { this.readyState = 3; this.emit('close', 1008); }
  terminate() { this.readyState = 3; this.emit('close', 1000); }
 }
 const local = createServer(async (req, res) => {
  if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  let text = ''; for await (const chunk of req) text += chunk;
  if (req.method === 'POST' && req.url === '/api/pi/sessions') { bodies.push(JSON.parse(text)); res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'created-session' })); return; }
  res.writeHead(404); res.end('{}');
 });
 await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
 const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-pending-')); const stateFile = path.join(dir, 'state.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages'], expiresAt: Date.now() + 60000 }));
 const key = randomUUID();
 const creation = { action: 'create', projectId: null, cwd: '/fixture', title: 'New', idempotencyKey: key };
 await mkdir(stateFile + '.operations', { recursive: true });
 await writeFile(path.join(stateFile + '.operations', key + '.json'), JSON.stringify({ fingerprint: JSON.stringify({ cwd: '/fixture', title: 'New' }), pending: true }));
 const client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: noMcp });
 const invoke = async input => { const answer = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability: 'streams', input })), false); return (await answer)[0]; };
 try {
  assert.equal((await invoke({ ...creation, cwd: '/other' })).ok, false, 'a different request under the same key is still refused');
  assert.equal(bodies.length, 0);
  const result = await invoke(creation);
  assert.equal(result.ok, true); assert.equal(result.result.id, 'created-session');
  assert.deepEqual(bodies, [{ cwd: '/fixture', idempotencyKey: key }], 'the adapter gets the key so it can answer a retry with the same session');
 } finally { await client.stop(); local.close(); await rm(dir, { recursive: true, force: true }); }
});
