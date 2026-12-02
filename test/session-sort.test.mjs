import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortSessions, sessionTime, SORTS } from '../dashboard/public/session-sort.js';
const s = (id, name, cwd, updatedAt) => ({ id, name, cwd, ...(updatedAt === undefined ? {} : { updatedAt }) });
const list = [s('b', 'Beta', '/w/z', 200), s('n', 'No time', '/w/a'), s('a', 'alpha', '/w/m', 300), s('c', 'Gamma', '/w/a', 100)];
const ids = (mode, input = list) => sortSessions(input, mode).map(x => x.id).join('');
test('newest first, oldest first; sessions without a time are last in both directions', () => {
  assert.equal(ids('recent'), 'abcn'); assert.equal(ids('oldest'), 'cban');
  assert.equal(ids(undefined), 'abcn', 'newest first is the default');
});
test('by name ignores case; by folder, then newest first inside a folder', () => {
  assert.deepEqual(sortSessions(list, 'name').map(x => x.name), ['alpha', 'Beta', 'Gamma', 'No time']);
  assert.deepEqual(sortSessions([s('1', 'zebra', '/'), s('2', 'Apple', '/'), s('3', 'banana', '/')], 'name').map(x => x.name), ['Apple', 'banana', 'zebra'], 'a capital letter does not sort before every small one');
  assert.deepEqual(sortSessions(list, 'folder').map(x => x.cwd), ['/w/a', '/w/a', '/w/m', '/w/z']);
  assert.equal(ids('folder'), 'cnab'.slice(0, 2) + 'ab', 'folder /w/a: c (has a time) before n (none); then /w/m a; then /w/z b');
});
test('the input is not changed, equal keys keep their order, hostile values do not throw', () => {
  const copy = JSON.stringify(list); sortSessions(list, 'recent'); assert.equal(JSON.stringify(list), copy);
  assert.equal(ids('recent', [s('x', 'a', '/', 5), s('y', 'b', '/', 5)]), 'xy');
  assert.doesNotThrow(() => sortSessions([{ id: 1 }, { id: 2, name: null, cwd: 5, updatedAt: 'x' }], 'name'));
  assert.equal(SORTS[0].value, 'recent');
});
test('the time label: clock today, date and clock otherwise, nothing when unknown', () => {
  const now = new Date(2026, 11, 1, 15, 0);
  assert.match(sessionTime({ updatedAt: new Date(2026, 11, 1, 9, 5).getTime() }, 'en', now).text, /9:05|09:05/);
  assert.match(sessionTime({ updatedAt: new Date(2026, 10, 20, 9, 5).getTime() }, 'en', now).text, /Nov 20, 2026/);
  assert.equal(sessionTime({}, 'en', now), undefined); assert.equal(sessionTime({ updatedAt: NaN }, 'en', now), undefined);
  assert.equal(sessionTime({ mtime: 1000 }, 'en', now).iso, new Date(1000).toISOString(), 'a disk entry carries mtime');
});
