import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiptOrder, pendingMessages, newestTime, splitReceipts, liveRows } from '../dashboard/public/pending-order.js';

test('a receipt is ordered by its send time, never before the newest message the chat had', () => {
  assert.equal(receiptOrder({ sentAt: 5000, floor: 1000 }), 5000);
  assert.equal(receiptOrder({ sentAt: 500, floor: 1000 }), 1001, 'a browser clock that runs behind does not push it above existing output');
  assert.equal(receiptOrder({}), 0);
});

test('receipts become list entries that carry the admitted status and previews', () => {
  const [entry] = pendingMessages([{ id: 'r1', text: 'hi', mode: 'steer', deliveryStatus: 'steer-queued', sentAt: 10, floor: 0, previews: [{ url: 'blob:x', name: 'a.png' }] }]);
  assert.equal(entry.id, 'pending:r1'); assert.equal(entry.role, 'user'); assert.equal(entry.order, 10);
  assert.equal(entry.pendingReceipt.status, 'steer-queued'); assert.equal(entry.pendingReceipt.previews.length, 1);
  assert.deepEqual(pendingMessages(undefined), []);
});

test('newestTime is the latest message time', () => {
  assert.equal(newestTime([{ order: 3 }, { order: 9 }, { order: 4 }]), 9);
  assert.equal(newestTime(undefined), 0);
});

test('a receipt sent while text streamed belongs inside the live text; others are sorted by time', () => {
  const a = { id: 'a', liveAtSend: 5 }, b = { id: 'b', liveAtSend: 0 }, c = { id: 'c', liveAtSend: 50 }, d = { id: 'd', liveAtSend: 2 };
  const { afterLive, sorted } = splitReceipts([a, b, c, d], 10);
  assert.deepEqual(afterLive.map(r => r.id), ['d', 'a'], 'in reading order');
  assert.deepEqual(sorted.map(r => r.id), ['b', 'c'], 'no live text at the time, or the text is a different one now (shorter)');
  assert.deepEqual(splitReceipts(undefined, 3), { afterLive: [], sorted: [] });
});

test('the live text is cut around the receipts, and what streams on continues below them', () => {
  const a = { id: 'a', liveAtSend: 5 };
  assert.deepEqual(liveRows('Hello world', [a]), [{ text: 'Hello' }, { receipt: a }, { text: ' world' }]);
  assert.deepEqual(liveRows('Hello', [a]), [{ text: 'Hello' }, { receipt: a }], 'nothing streamed after it yet');
  assert.deepEqual(liveRows('Hello world', []), [{ text: 'Hello world' }]);
  assert.deepEqual(liveRows('', []), []);
});

test('the boundary and several receipts in one live text', () => {
  const edge = { id: 'e', liveAtSend: 10 };
  assert.deepEqual(splitReceipts([edge], 10).afterLive, [edge], 'sent at the very end of the text on screen still stands behind it');
  assert.deepEqual(splitReceipts([edge], 9).sorted, [edge], 'the text is shorter now: not the same text');
  const a = { id: 'a', liveAtSend: 3 }, b = { id: 'b', liveAtSend: 8 };
  assert.deepEqual(liveRows('One two three', [a, b]), [{ text: 'One' }, { receipt: a }, { text: ' two ' }, { receipt: b }, { text: 'three' }]);
});
