import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';

async function harness(handler, chats = {}) {
  let ws; const seen = [];
  class FakeWS extends EventEmitter { readyState = 1; bufferedAmount = 0; constructor() { super(); ws = this; } send(text) { this.emit('response', JSON.parse(text)); } close() { this.readyState = 3; this.emit('close'); } terminate() { this.close(); } ping() {} }
  const local = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return res.write(': ready\n\n'); }
    let raw = ''; for await (const chunk of req) raw += chunk; seen.push([req.method, req.url, raw ? JSON.parse(raw) : undefined]);
    return handler(req, res, seen);
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-send-')), stateFile = path.join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages'], expiresAt: Date.now() + 60000 }));
  await writeFile(stateFile + '.chats.json', JSON.stringify({ version: 1, sessions: chats }));
  const client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
  const ask = async (capability, input) => { const id = randomUUID(); const reply = new Promise(resolve => { const receive = frame => { if (frame.id === id) { ws.off('response', receive); resolve(frame); } }; ws.on('response', receive); }); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id, capability, input })), false); return reply; };
  return { ask, seen, close: async () => { await client.stop?.(); local.closeAllConnections?.(); local.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('a message PI refused BEFORE taking it is reported with its reason and can be sent again (it is not "already submitted")', async () => {
  let mode = 'busy'; const id = randomUUID();
  const h = await harness((req, res) => {
    if (mode === 'ok') { res.statusCode = 200; return res.end(JSON.stringify({ accepted: true })); }
    res.statusCode = 409; res.end(JSON.stringify({ error: 'free text /Users/secret', code: 'not-delivered', ...(mode === 'busy' ? { reason: 'busy' } : {}) }));
  });
  try {
    const first = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.equal(first.ok, true); assert.deepEqual(first.result, { refused: 'busy' }, 'the reason is a fixed word');
    assert.ok(!JSON.stringify(first).includes('secret'), 'the adapter text never leaves the machine');
    mode = 'plain';
    const second = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.deepEqual(second.result, { refused: 'rejected' }, 'the SAME message is tried again (not "already submitted"), and without a reason it is "rejected"');
    mode = 'ok';
    const third = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.deepEqual(third.result, { accepted: true });
    const again = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.equal(again.ok, false, 'once accepted, a repeat is still refused (no double delivery)');
    assert.deepEqual((await h.ask('messages', { action: 'submission-status', streamId: 'live-1', id })).result, { status: 'accepted' });
  } finally { await h.close(); }
});

test('an unknown outcome (PI vanished mid-command, a hostile reason) stays "unknown": the same message is NOT sent twice', async () => {
  const id = randomUUID(); let posts = 0;
  const h = await harness((req, res) => { posts++; res.statusCode = 409; res.end(JSON.stringify({ error: 'x', reason: 'A bad reason /with/slashes' })); });
  try {
    const first = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.equal(first.ok, false);
    const second = await h.ask('messages', { action: 'send', streamId: 'live-1', id, text: 'hello' });
    assert.equal(second.ok, false); assert.equal(posts, 1, 'the second attempt never reached PI');
  } finally { await h.close(); }
});

test('idle send acknowledges queue admission, checks the exact receipt and retries only a definite rejection', async () => {
 let status = 'queued', posts = 0;
 const input = { action: 'send', streamId: 'live-1', id: randomUUID(), text: 'wait', mode: 'idle' };
 const h = await harness((req, res) => {
  if (req.method === 'GET') {
   assert.equal(req.url, `/api/pi/sessions/live-1/idle-submission?id=${input.id}`);
   return res.end(JSON.stringify({ status }));
  }
  posts++; res.statusCode = 202; res.end(JSON.stringify({ queued: true }));
 });
 try {
  assert.deepEqual((await h.ask('messages', input)).result, { queued: true });
  assert.deepEqual(h.seen.at(-1), ['POST', '/api/pi/sessions/live-1/prompt', { text: 'wait', mode: 'idle', submissionId: input.id }]);
  const lookup = () => h.ask('messages', { action: 'submission-status', streamId: input.streamId, id: input.id });
  assert.deepEqual((await lookup()).result, { status: 'queued' });
  assert.equal((await h.ask('messages', input)).ok, false);
  status = 'unknown'; assert.equal((await h.ask('messages', input)).ok, false);
  assert.equal(posts, 1);
  status = 'rejected';
  const retried = await Promise.all([h.ask('messages', input), h.ask('messages', input)]);
  assert.equal(retried.filter(reply => reply.ok).length, 1, 'overlapping retries cannot both forward to PI');
  assert.equal(posts, 2);
  status = 'accepted'; assert.deepEqual((await lookup()).result, { status: 'accepted' });
  assert.equal((await h.ask('messages', input)).ok, false); assert.equal(posts, 2);
 } finally { await h.close(); }
});

test('arbitrary slash input crosses messages/send unchanged, exactly once', async () => {
 const h = await harness((req, res) => res.end(JSON.stringify({ disposition: 'handled' })));
 try {
  for (const text of ['/commit-and-push', '/skill:arbitrary args', '/unknown-command']) {
   const input = { action: 'send', streamId: 'live-1', id: randomUUID(), text };
   assert.deepEqual((await h.ask('messages', input)).result, { disposition: 'handled' });
   assert.deepEqual(h.seen.at(-1), ['POST', '/api/pi/sessions/live-1/prompt', { text }]);
   const posts = h.seen.length;
   assert.equal((await h.ask('messages', input)).ok, false);
   assert.equal(h.seen.length, posts);
  }
 } finally { await h.close(); }
});

test('compact traverses existing central messages/send once and returns maintenance admission', async () => {
 let posts = 0;
 const h = await harness((req, res) => { posts++; res.end(JSON.stringify({ accepted: true, operation: 'compact', completion: 'event' })); });
 try {
  const input = { action: 'send', streamId: 'live-1', id: randomUUID(), text: '/compact Keep decisions' };
  const reply = await h.ask('messages', input);
  assert.deepEqual(reply.result, { accepted: true, operation: 'compact', completion: 'event' });
  assert.deepEqual(h.seen.at(-1), ['POST', '/api/pi/sessions/live-1/prompt', { text: input.text }]);
  assert.equal((await h.ask('messages', input)).ok, false); assert.equal(posts, 1);
 } finally { await h.close(); }
});

test('a saved session that a PI process has opened is listed ONCE, as the live one', async () => {
  let live = false;
  const h = await harness((req, res) => res.end(JSON.stringify({ sessions: live
    ? [{ id: '019f-native', nativeId: undefined, owner: 'rpc', name: 'My work', cwd: '/x' }]
    : [{ id: 'disk_abc', nativeId: '019f-native', owner: 'disk', name: 'My work', cwd: '/x' }] })), { disk_abc: { status: 'active' }, '019f-native': { status: 'active' } });
  try {
    const before = (await h.ask('streams', { action: 'list' })).result.streams;
    assert.deepEqual(before.map(item => [item.id, item.readOnly]), [['disk_abc', true]], 'before: only the saved entry exists');
    live = true;
    const after = (await h.ask('streams', { action: 'list' })).result.streams;
    assert.deepEqual(after.map(item => [item.id, item.title, item.readOnly]), [['019f-native', 'My work', false]], 'the saved entry is gone, the live one stays');
    assert.ok(after.every(item => !('native' in item)), 'no internal field leaks');
  } finally { await h.close(); }
});

test('live to saved to live replaces the cached writable ghost without losing the chat choice', async () => {
  let live = true;
  const h = await harness((req, res) => res.end(JSON.stringify({ sessions: live
    ? [{ id: 'native-live', owner: 'rpc', name: 'Work', cwd: '/x' }]
    : [{ id: 'disk_saved', nativeId: 'native-live', owner: 'disk', name: 'Work', cwd: '/x', updatedAt: Date.now() }] })), { 'native-live': { status: 'active' } });
  try {
    assert.deepEqual((await h.ask('streams', { action: 'list' })).result.streams.map(s => s.id), ['native-live']);
    live = false;
    for (let i = 0; i < 3; i++) {
      const streams = (await h.ask('streams', { action: 'list' })).result.streams;
      assert.deepEqual(streams.map(s => [s.id, s.readOnly, s.unavailable]), [['disk_saved', true, false]]);
    }
    live = true;
    assert.deepEqual((await h.ask('streams', { action: 'list' })).result.streams.map(s => [s.id, s.readOnly]), [['native-live', false]]);
  } finally { await h.close(); }
});

test('a disconnected RPC owner is shown as readable, not as a writable or missing chat', async () => {
  const h = await harness((req, res) => res.end(JSON.stringify({ sessions: [{ id: 'reserved', owner: 'rpc', name: 'Work', readOnly: true, connected: false }] })), { reserved: { status: 'active' } });
  try {
    const { streams } = (await h.ask('streams', { action: 'list' })).result;
    assert.deepEqual(streams.map(s => [s.id, s.readOnly, s.unavailable]), [['reserved', true, false]]);
  } finally { await h.close(); }
});

test('a chat whose PI process is gone stays on the dashboard as a saved session (the choice made for its live id still counts)', async () => {
  const h = await harness((req, res) => res.end(JSON.stringify({ sessions: [{ id: 'disk_xyz', nativeId: '019f-gone', owner: 'disk', name: 'Deployment', cwd: '/x', updatedAt: Date.now() - 3600000 }, { id: 'disk_other', nativeId: '019f-other', owner: 'disk', name: 'Never chosen', cwd: '/x', updatedAt: Date.now() }, { id: 'disk_removed', nativeId: '019f-removed', owner: 'disk', name: 'Removed', cwd: '/x', updatedAt: Date.now() }] })),
    { '019f-gone': { status: 'active' }, '019f-removed': { status: 'deleted' } });
  try {
    const streams = (await h.ask('streams', { action: 'list' })).result.streams;
    assert.deepEqual(streams.map(item => [item.id, item.readOnly]), [['disk_xyz', true]], 'listed (read-only, can be continued); an unchosen or removed one is not');
    assert.ok(streams.every(item => !('native' in item) && !('nativeId' in item)), 'no internal field leaks to the browser');
  } finally { await h.close(); }
});

test('a long-finished session does not come back through an old choice made for its native id; a choice for the saved id itself always counts', async () => {
  const day = 24 * 3600000, now = Date.now();
  const h = await harness((req, res) => res.end(JSON.stringify({ sessions: [
    { id: 'disk_old', nativeId: '019f-old', owner: 'disk', name: 'Months old', cwd: '/x', updatedAt: now - 40 * day },
    { id: 'disk_chosen', nativeId: '019f-chosen', owner: 'disk', name: 'Old but chosen here', cwd: '/x', updatedAt: now - 40 * day },
    { id: 'disk_recent', nativeId: '019f-recent', owner: 'disk', name: 'Ended an hour ago', cwd: '/x', updatedAt: now - 3600000 },
    // released by the gateway a minute ago to make room for a new chat; its file is 40 days old
    { id: 'disk_released', nativeId: '019f-released', owner: 'disk', name: 'Released for room', cwd: '/x', updatedAt: now - 40 * day, releasedAt: now - 60000 },
    { id: 'disk_reboot', nativeId: '019f-reboot', owner: 'disk', name: 'From previous boot', cwd: '/x', updatedAt: now - 40 * day, fromPreviousBoot: true }] })),
    { '019f-old': { status: 'active' }, 'disk_chosen': { status: 'active' }, '019f-recent': { status: 'active' }, '019f-released': { status: 'active' }, '019f-reboot': { status: 'active' } });
  try {
    const streams = (await h.ask('streams', { action: 'list' })).result.streams;
    assert.deepEqual(streams.map(item => item.id).sort(), ['disk_chosen', 'disk_reboot', 'disk_recent', 'disk_released'], 'known stopped brokers keep their dashboard choice however old the file is');
  } finally { await h.close(); }
});

test('closing, archiving or removing a chat on the dashboard also closes its PI process; active and unbound chats are never touched', async () => {
  const h = await harness((req, res) => {
    if (req.url === '/api/pi/sessions') return res.end(JSON.stringify({ sessions: ['act', 'cls', 'arc', 'del', 'unb'].map(id => ({ id, owner: 'rpc', name: id })).concat([{ id: 'disk_x', owner: 'disk', name: 'saved' }, { id: 'tui', owner: 'tui', name: 't' }]) }));
    res.end(JSON.stringify({ closed: true }));
  }, { act: { status: 'active' }, cls: { status: 'closed' }, arc: { status: 'archived' }, del: { status: 'deleted' }, disk_x: { status: 'archived' }, tui: { status: 'archived' } });
  try {
    for (let i = 0; i < 40 && h.seen.filter(item => item[1].endsWith('/close')).length < 3; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const closed = h.seen.filter(item => item[0] === 'POST' && item[1].endsWith('/close')).map(item => item[1].split('/')[4]).sort();
    assert.deepEqual(closed, ['arc', 'cls', 'del'], 'only RPC chats the dashboard closed, archived or removed');
  } finally { await h.close(); }
});

test('choosing Close / Archive in the dashboard closes the PI process at once, not only at the next sweep', async () => {
  const h = await harness((req, res) => {
    if (req.url === '/api/pi/sessions') return res.end(JSON.stringify({ sessions: [{ id: 'one', owner: 'rpc', name: 'one' }] }));
    res.end(JSON.stringify({ closed: true }));
  }, { one: { status: 'active' } });
  try {
    await h.ask('messages', { action: 'pi-chats', operation: 'set', sessionId: 'one', status: 'archived' });
    for (let i = 0; i < 30 && !h.seen.some(item => item[1].endsWith('/one/close')); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(h.seen.some(item => item[0] === 'POST' && item[1] === '/api/pi/sessions/one/close'), 'the process is closed right after archiving');
  } finally { await h.close(); }
});
