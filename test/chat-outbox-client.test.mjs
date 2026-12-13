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
