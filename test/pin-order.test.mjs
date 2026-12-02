import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pinKey, pinnedOf, unpinnedOf, applyPins, dropBefore, movePatch, stepPatch, MAX_PINNED, PIN_KEY } from '../dashboard/public/pin-order.js';
import { sanitize, applyLocal, DEFAULTS } from '../dashboard/public/preferences.js';

const A = pinKey('akira', '1'), B = pinKey('akira', '2'), C = pinKey('pi', '3');
test('keys: chat:<agent>:<id>, the local agent is "local"', () => {
  assert.equal(pinKey(undefined, 'x'), 'chat:local:x'); assert.equal(A, 'chat:akira:1');
  assert.ok(PIN_KEY.test(A)); for (const bad of ['project:a:1', 'a', 'chat:a', 'chat:a b:1', 'chat::1']) assert.equal(PIN_KEY.test(bad), false, bad);
});
test('a pinned list shows the chats of THIS agent in the operator order; missing chats stay in the list but are not shown', () => {
  const streams = [{ id: '1' }, { id: '2' }, { id: '9' }];
  assert.deepEqual(pinnedOf([B, C, A], 'akira', streams).map(s => s.id), ['2', '1'], 'order of the list, not of the streams; the other agent\'s pin is not mine');
  assert.deepEqual(pinnedOf([pinKey('akira', 'gone')], 'akira', streams), [], 'a deleted chat is skipped');
  assert.deepEqual(unpinnedOf([A], 'akira', streams).map(s => s.id), ['2', '9'], 'the others keep their order');
});
test('applyPins follows the server: pin last without duplicates, unpin, move in front, bounded', () => {
  assert.deepEqual(applyPins([A], { pin: [B, A] }), [A, B]);
  assert.deepEqual(applyPins([A, B, C], { unpin: [B] }), [A, C]);
  assert.deepEqual(applyPins([A, B, C], { move: { key: C, before: A } }), [C, A, B]);
  assert.deepEqual(applyPins([A, B, C], { move: { key: A, before: null } }), [B, C, A]);
  assert.deepEqual(applyPins([A, B, C], { move: { key: B, before: B } }), [A, B, C]);
  assert.deepEqual(applyPins([A, B], { move: { key: C, before: A } }), [A, B], 'an unpinned chat cannot be moved');
  assert.deepEqual(applyPins([A, B], { move: { key: A, before: C } }), [A, B], 'nor in front of an unpinned one');
  assert.equal(applyPins([], { pin: Array.from({ length: MAX_PINNED + 5 }, (_, i) => `chat:a:${i}`) }).length, MAX_PINNED);
});
test('drop position: in front of the first row whose middle is below the pointer, else last; never in front of itself', () => {
  const rows = [{ key: A, top: 0, bottom: 30 }, { key: B, top: 30, bottom: 60 }, { key: C, top: 60, bottom: 90 }];   // middles: 15, 45, 75
  assert.equal(dropBefore(rows, 5, B), A, 'above the middle of A');
  assert.equal(dropBefore(rows, 20, C), B, 'between the middles of A and B: in front of B');
  assert.equal(dropBefore(rows, 50, A), C, 'below the middle of B: in front of C');
  assert.equal(dropBefore(rows, 200, A), null, 'below everything = last');
  assert.equal(dropBefore(rows, 29, B), C, 'B itself is skipped: the next one below is C');
  assert.equal(dropBefore(rows, 5, A), B, 'A itself is skipped: the next one is B');
  assert.equal(dropBefore([], 10, A), null);
});
test('movePatch is undefined when nothing would change', () => {
  const list = [A, B, C];
  assert.deepEqual(movePatch(list, C, A), { move: { key: C, before: A } });
  assert.deepEqual(movePatch(list, A, null), { move: { key: A, before: null } });
  assert.equal(movePatch(list, A, B), undefined, 'A is already in front of B');
  assert.equal(movePatch(list, C, null), undefined, 'C is already last');
  assert.equal(movePatch(list, B, B), undefined); assert.equal(movePatch(list, pinKey('x', 'y'), A), undefined, 'not pinned');
  assert.equal(movePatch(list, A, pinKey('x', 'y')), undefined, 'unknown target');
  for (const [dragged, before] of [[A, C], [B, null], [C, B]]) { const patch = movePatch(list, dragged, before); const next = applyPins(list, patch); assert.notDeepEqual(next, list); assert.equal(next.length, 3); }
});
test('stepPatch moves one place', () => {
  const list = [A, B, C];
  assert.deepEqual(applyPins(list, stepPatch(list, B, -1)), [B, A, C]);
  assert.deepEqual(applyPins(list, stepPatch(list, A, 1)), [B, A, C]);
  assert.deepEqual(applyPins(list, stepPatch(list, B, 1)), [A, C, B]);
  assert.equal(stepPatch(list, A, -1), undefined); assert.equal(stepPatch(list, C, 1), undefined); assert.equal(stepPatch(list, pinKey('x', 'y'), 1), undefined);
});
test('preferences: pinned is kept, validated and changed locally like on the server', () => {
  assert.deepEqual(DEFAULTS.pinned, []);
  assert.deepEqual(sanitize({ pinned: [A, A, 'project:a:1', 7, B] }).pinned, [A, B], 'duplicates, projects and junk are dropped');
  assert.deepEqual(sanitize({}).pinned, []); assert.deepEqual(sanitize({ pinned: 'x' }).pinned, []);
  const base = sanitize({ pinned: [A] });
  assert.deepEqual(applyLocal(base, { pin: [B] }).pinned, [A, B]); assert.deepEqual(base.pinned, [A], 'the old value is not changed');
  assert.deepEqual(applyLocal(base, { hide: ['chat:x:1'] }).pinned, [A], 'other changes keep the pins');
});
