import test from 'node:test';
import assert from 'node:assert/strict';
import { messageStatus, messageStatusBadge, pendingMessageStatus } from '../dashboard/public/message-status.js';
import { settleReceipts } from '../dashboard/public/receipts.js';
import { historyAround, historyPage } from '../pi-adapter/history-page.mjs';
import { messageDigest, runMessageId } from '../hermes-adapter/run-message-status.mjs';

test('badges distinguish queue admission, refusal, unknown delivery and outcome', () => {
 assert.equal(pendingMessageStatus({ sending: true, unconfirmed: true }), 'sending');
 assert.equal(pendingMessageStatus({ queued: true }), 'idle-queued');
 assert.equal(pendingMessageStatus({ refused: true, unconfirmed: true }), 'rejected');
 assert.equal(pendingMessageStatus({ unconfirmed: true }), 'unknown');
 assert.deepEqual(['accepted', 'steer-queued', 'idle-queued', 'completed', 'failed'].map(key => messageStatusBadge(key)[0]), ['👀', '🕒', '⏳', '✅', '❌']);
 assert.equal(messageStatusBadge('__proto__'), undefined);
 assert.equal(messageStatus({ role: 'assistant', deliveryStatus: 'completed' }), undefined);
 assert.equal(messageStatus({ role: 'user', accepted: false }), 'unknown');
});

test('a correlated native receipt does not settle against an identical different row', () => {
 const receipt = { id: 'submission', exactIdentity: true, text: 'repeat', previousIds: [] };
 const messages = [{ id: 'older', role: 'user', text: 'repeat' }, { id: 'exact', role: 'user', text: 'native rewrite' }];
 assert.deepEqual(settleReceipts([receipt], messages, { authoritative: true }).pending, [receipt]);
 const issued = { ...receipt, messageId: 'exact' };
 assert.deepEqual(settleReceipts([issued], messages, { authoritative: true }).delivered, [issued]);
});

test('Pi outcomes follow native branch boundaries, including steers and not-yet-completed tool steps', () => {
 const entries = [];
 const add = (id, role, stopReason) => entries.push({ id, parentId: entries.at(-1)?.id, type: 'message', message: { role, stopReason, content: [{ type: 'text', text: id }] } });
 add('first', 'user'); add('step', 'assistant', 'toolUse'); add('steer', 'user'); add('ok', 'assistant', 'stop');
 add('second', 'user'); add('failure', 'assistant', 'error');
 add('third', 'user'); add('limit', 'assistant', 'length');
 add('fourth', 'user'); add('abort', 'assistant', 'aborted');
 add('active', 'user'); add('tool', 'assistant', 'toolUse');
 const statuses = page => Object.fromEntries(page.messages.filter(row => row.role === 'user').map(row => [row.id, row.deliveryStatus]));
 assert.deepEqual(statuses(historyPage(entries, 'tool')), { first: 'completed', steer: 'completed', second: 'failed', third: 'incomplete', fourth: 'cancelled', active: 'processing' });
 assert.equal(statuses(historyAround(entries, 'tool', 'second')).second, 'failed');
 assert.equal(statuses(historyPage(entries, 'active')).active, 'accepted');
 assert.equal(statuses(historyPage(entries, 'tool', 'failure')).second, 'failed');
});

test('Hermes native-runs fallback requires one new user row beyond the captured boundary', () => {
 const row = (id, text) => ({ id, text, role: 'user' });
 const rows = [row('7', 'same prompt'), row('8', 'same prompt')];
 const receipt = { floor: '7', digest: messageDigest('same prompt') };
 assert.equal(runMessageId(receipt, rows, { terminal: true }), '8');
 assert.equal(runMessageId(receipt, rows, { terminal: false }), undefined);
 assert.equal(runMessageId(receipt, rows.slice(1), { terminal: true, more: true }), undefined);
 assert.equal(runMessageId(receipt, [...rows, row('9', 'same prompt')], { terminal: true }), undefined);
 assert.equal(runMessageId(receipt, [rows[0], { ...rows[1], truncated: true }], { terminal: true }), undefined);
 assert.equal(runMessageId(receipt, rows, { nativeRow: 8 }), '8');
 assert.equal(runMessageId(receipt, rows, { nativeRow: 11, terminal: true }), undefined);
});
