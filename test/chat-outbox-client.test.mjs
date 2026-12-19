import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAT_OUTBOX, createChatOutboxClient, isExplicitUnsupported } from '../dashboard/public/chat-outbox-client.js';

const sent = { id: 'm', agentId: 'a', streamId: 'existing', text: 'message' };
const row = { id: sent.id, agentId: sent.agentId, streamId: sent.streamId, state: 'queued', updatedAt: 1 };

test('only the explicit unsupported 409 permits a live fallback', () => {
 const unsupported = 'This agent does not support durable chat delivery; send the message live';
 assert.equal(isExplicitUnsupported(Object.assign(Error(unsupported), { status: 409 })), false);
 assert.equal(isExplicitUnsupported(Object.assign(Error('Message id already used for different content'), { status: 409 })), false);
 assert.equal(isExplicitUnsupported(Object.assign(Error(unsupported), { status: 503 })), false);
 assert.equal(isExplicitUnsupported(Error('HTTP response lost')), false);
 assert.equal(isExplicitUnsupported(undefined), false);
 // Machine-readable refusal of current backends: only with the proof that nothing was queued.
 const coded = message => Object.assign(Error(message), { status: 409, code: 'DURABLE_CHAT_UNSUPPORTED', queued: false });
 assert.equal(isExplicitUnsupported(coded('This agent does not support durable chat delivery; nothing was queued. Send the message live.')), true);
 assert.equal(isExplicitUnsupported(Object.assign(coded('x'), { queued: undefined })), false);
 assert.equal(isExplicitUnsupported(Object.assign(coded('x'), { queued: true })), false);
 assert.equal(isExplicitUnsupported(Object.assign(coded('x'), { status: 503 })), false);
 assert.equal(isExplicitUnsupported(Object.assign(Error(unsupported), { status: 409, code: 'OTHER' })), false);
});

test('a status update from the agent wins over a delayed backend admission response', async () => {
 let respond;
 const change = [];
 const outbox = createChatOutboxClient({ request(path, data) {
  assert.equal(path, CHAT_OUTBOX); assert.deepEqual(data, sent);
  return new Promise(resolve => { respond = resolve; });
 }, onChange: (...args) => change.push(args) });
 const send = outbox.submit(sent);
 const admitted = { ...row, state: 'delivered' };
 outbox.receive(admitted);
 respond({ message: row });
 assert.deepEqual(await send, admitted);
 assert.deepEqual(outbox.list('a', 'existing'), [admitted]);
 assert.deepEqual(change, [['a', 'existing']]);
});

test('outbox badges stay with their exact submission across late replies and transcript handoff', async () => {
 const outbox = createChatOutboxClient({ request: async () => ({ message: row }) });
 outbox.receive({ ...row, state: 'delivered', updatedAt: 2 });
 await outbox.submit(sent, { sentAt: 10, floor: 9, liveAtSend: 4 });
 const pending = messages => outbox.pending('a', 'existing', messages);
 const other = { role: 'user', text: sent.text, id: 'other' };
 assert.equal(pending([other])[0].deliveryStatus, 'accepted');
 assert.equal(pending([other])[0].liveAtSend, 4);
 assert.deepEqual(outbox.pending('a', 'different', []), []);
 assert.deepEqual(outbox.pending('different', 'existing', []), []);
 const exact = { ...other, id: sent.id };
 const assistant = { ...exact, role: 'assistant' };
 assert.equal(pending([assistant]).length, 1);
 assert.deepEqual(pending([exact]), []);
 assert.deepEqual(pending([]), [], 'paging does not resurrect a settled preview');
 const decorated = outbox.decorate('a', 'existing', [other, assistant, exact, { ...exact, deliveryStatus: 'completed' }]);
 assert.deepEqual(decorated.map(m => m.deliveryStatus), [undefined, undefined, 'accepted', 'completed']);
 assert.equal(exact.deliveryStatus, undefined, 'the display overlay does not change the authoritative history');
});

test('follow-up transitions never turn a failed or uncertain send into acceptance', async () => {
 const outbox = createChatOutboxClient({ request: async () => ({ message: row }) });
 await outbox.submit(sent, { sentAt: 10 });
 const status = () => outbox.pending('a', 'existing', [])[0].deliveryStatus;
 assert.equal(status(), 'follow-up-queued');
 outbox.receive({ ...row, state: 'sending', updatedAt: 2 }); assert.equal(status(), 'sending');
 outbox.receive({ ...row, state: 'failed', updatedAt: 3, outcome: 'unknown' }); assert.equal(status(), 'unknown');
 outbox.receive({ ...row, state: 'failed', updatedAt: 4, outcome: 'not-delivered' }); assert.equal(status(), 'rejected');
});

test('uncertain acceptance is not replayed automatically; resync is a scoped read', async () => {
 const calls = [];
 const outbox = createChatOutboxClient({ async request(...args) {
  calls.push(args);
  if (args.length === 2) throw Error('HTTP response lost');
  return { messages: [row, { ...row, agentId: 'different' }] };
 } });
 await assert.rejects(outbox.submit(sent), /HTTP response lost/);
 assert.deepEqual(calls, [[CHAT_OUTBOX, sent]]);
 await outbox.refresh('a', 'existing');
 assert.deepEqual(calls, [[CHAT_OUTBOX, sent], [`${CHAT_OUTBOX}?agentId=a&streamId=existing`]]);
 assert.deepEqual(outbox.list('a', 'existing'), [row]);
 assert.deepEqual(outbox.list('different', 'existing'), []);
});
