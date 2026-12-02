import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentMark } from '../dashboard/public/rail-marks.js';

// Which circle marks the reader's place. Chats are tool heavy: the loaded rows often contain NO message of mine.
const user = id => ({ id, role: 'user' }), other = id => ({ id, role: 'assistant' });
const outline = [{ id: 'u1', index: 0 }, { id: 'u2', index: 100 }, { id: 'u3', index: 400 }, { id: 'u4', index: 590 }];
const marks = outline.map(mark => ({ ...mark }));
const tail = Array.from({ length: 64 }, (_, i) => other('t' + i));             // the newest 64 rows of a 600-message chat, none of them mine

test('at the end of the chat the newest circle is marked, even when no loaded row is mine', () => {
  assert.equal(currentMark({ marks, outline, total: 600, loaded: tail, firstId: 't0', atEnd: true }).id, 'u4');
});
test('reading the loaded end without a message of mine: the place comes from the total, not from the first circle', () => {
  // first visible row t10 is message 546 of 600: the last circle at or above is u3 (400), not u1
  assert.equal(currentMark({ marks, outline, total: 600, loaded: tail, firstId: 't10', atEnd: false }).id, 'u3');
});
test('a loaded message of mine fixes the place; rows above it count back from it', () => {
  const loaded = [other('a'), other('b'), user('u2'), other('c'), other('d')];
  assert.equal(currentMark({ marks, outline, total: 600, loaded, firstId: 'd', atEnd: false }).id, 'u2');
  assert.equal(currentMark({ marks, outline, total: 600, loaded, firstId: 'a', atEnd: false }).id, 'u1', 'above u2 the earlier circle is marked');
});
test('rows below a loaded message of mine count forward from it: a circle between two of mine is chosen by distance', () => {
  // loaded: u2 (100) then 350 rows; the first visible row is 300 rows below u2 = message 400-ish place 400 -> u3 is at 400
  const loaded = [user('u2'), ...Array.from({ length: 320 }, (_, i) => other('r' + i))];
  assert.equal(currentMark({ marks, outline, total: 600, loaded, firstId: 'r299', atEnd: false }).id, 'u3', 'row 300 after u2 (100) is place 400');
  assert.equal(currentMark({ marks, outline, total: 600, loaded, firstId: 'r298', atEnd: false }).id, 'u2', 'row 299 after u2 is place 399: still u2');
});
test('a detached window (not the end) never takes its place from the total', () => {
  assert.equal(currentMark({ marks, outline, total: 600, loaded: tail, firstId: 't10', atEnd: false, tail: false }), undefined);
});
test('no circles, nothing marked', () => assert.equal(currentMark({ marks: [], outline: [], total: 3, loaded: [], atEnd: true }), undefined));
