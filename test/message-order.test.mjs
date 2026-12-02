import test from 'node:test';
import assert from 'node:assert/strict';
import { chronological, appendNewer, prependOlder } from '../dashboard/public/history-window.js';
import { projectMessage } from '../pi-adapter/history-page.mjs';

// The real shape from a PI session: a message typed while the agent works is APPENDED after the running step
// (later `timestamp`), but it was created before that step ended (`order`).
const iso = ms => new Date(ms).toISOString();
const T = 1795961600000;
const history = [
 { id: 'u1', role: 'user', text: 'first', timestamp: iso(T), order: T },
 { id: 'a1', role: 'assistant', text: 'working', timestamp: iso(T + 29000), order: T + 5000 },
 { id: 'r1', role: 'toolResult', text: 'tool output', timestamp: iso(T + 30072), order: T + 30072 },
 { id: 'u2', role: 'user', text: 'typed meanwhile', timestamp: iso(T + 30083), order: T + 27898 },
 { id: 'a2', role: 'assistant', text: 'answer', timestamp: iso(T + 47000), order: T + 30086 },
];
const ids = list => list.map(message => message.id);

test('a message typed while the agent worked is sorted to the moment it was typed', () => {
 assert.deepEqual(ids(chronological(history)), ['u1', 'a1', 'u2', 'r1', 'a2']);
});

test('already ordered history is returned untouched (same array, no churn)', () => {
 const ordered = [{ id: 'a', timestamp: 1 }, { id: 'b', timestamp: 2 }];
 assert.equal(chronological(ordered), ordered);
});

test('equal or missing times keep the arrival order; a message without a time never jumps', () => {
 const list = [{ id: 'a', order: 10 }, { id: 'b' }, { id: 'c', order: 10 }, { id: 'd', order: 5 }];
 assert.deepEqual(ids(chronological([{ id: 'x' }, { id: 'y' }, { id: 'z' }])), ['x', 'y', 'z']);
 assert.deepEqual(ids(chronological([{ id: 'a', order: 10 }, { id: 'b' }, { id: 'c', order: 20 }])), ['a', 'b', 'c']);
});

test('Hayate agents (`at`) and ISO strings are ordered too', () => {
 assert.deepEqual(ids(chronological([{ id: 'late', at: 2000 }, { id: 'early', at: 1000 }])), ['early', 'late']);
 assert.deepEqual(ids(chronological([{ id: 'late', timestamp: iso(2000000) }, { id: 'early', timestamp: iso(1000000) }])), ['early', 'late']);
});

test('live merging and paging keep append order in storage and show time order', () => {
 const tail = history.slice(0, 3);
 const merged = appendNewer(tail, null, [history[3], history[4]]);
 assert.deepEqual(ids(merged.history), ['u1', 'a1', 'r1', 'u2', 'a2']);
 assert.deepEqual(ids(chronological(merged.history)), ['u1', 'a1', 'u2', 'r1', 'a2']);
 const older = prependOlder(history.slice(3), { messages: history.slice(0, 3), before: null });
 assert.deepEqual(ids(chronological(older.history)), ['u1', 'a1', 'u2', 'r1', 'a2']);
});

test('the PI adapter sends the creation time next to the append time', () => {
 const projected = projectMessage({ id: 'u2', timestamp: iso(T + 30083), message: { role: 'user', content: 'typed meanwhile', timestamp: T + 27898 } });
 assert.equal(projected.order, T + 27898);
 assert.equal(projected.timestamp, iso(T + 30083));
 assert.equal('order' in projectMessage({ id: 'x', timestamp: iso(T), message: { role: 'user', content: 'no time' } }), false);
});

test('equal times keep arrival order and an earlier message sorts first', () => {
 assert.deepEqual(ids(chronological([{ id: 'a', order: 10 }, { id: 'c', order: 10 }, { id: 'd', order: 5 }])), ['d', 'a', 'c']);
});

test('the PI adapter keeps the order field on a page it serves', async () => {
 const { historyPage } = await import('../pi-adapter/history-page.mjs');
 const entries = [
  { id: 'e1', parentId: null, type: 'message', timestamp: iso(T), message: { role: 'user', content: 'one', timestamp: T } },
  { id: 'e2', parentId: 'e1', type: 'message', timestamp: iso(T + 9000), message: { role: 'user', content: 'two', timestamp: T + 4000 } },
 ];
 const page = historyPage(entries, 'e2');
 assert.deepEqual(page.messages.map(m => m.order), [T, T + 4000]);
});

test('successive merges at the retention limit never lose a message that was appended late but typed early', () => {
 // append order r1, u2 (typed earlier than r1), n3. Limit 2.
 let state = appendNewer([{ id: 'r1', order: 3000 }], 'c0', [{ id: 'u2', order: 2000 }], 2);
 assert.deepEqual(ids(state.history), ['r1', 'u2'], 'stored in append order');
 assert.deepEqual(ids(chronological(state.history)), ['u2', 'r1'], 'shown in time order');
 state = appendNewer(state.history, state.before, [{ id: 'n3', order: 4000 }], 2);
 assert.deepEqual(ids(state.history), ['u2', 'n3'], 'the cut drops the earliest APPENDED message (r1)');
 assert.equal(state.before, 'u2', 'older history = everything appended before u2, which includes r1');
 const older = prependOlder(state.history, { messages: [{ id: 'r1', order: 3000 }], before: 'c0' }, 3);
 assert.deepEqual(ids(older.history), ['r1', 'u2', 'n3']);
 assert.deepEqual(ids(chronological(older.history)), ['u2', 'r1', 'n3']);
});

test('prependOlder at the limit keeps the oldest-appended messages and marks the window detached', () => {
 const trimmed = prependOlder([{ id: 'x', order: 5 }], { messages: [{ id: 'p', order: 9 }, { id: 'q', order: 1 }], before: 'b' }, 2);
 assert.deepEqual(ids(trimmed.history), ['p', 'q']);
 assert.equal(trimmed.detached, true);
});
