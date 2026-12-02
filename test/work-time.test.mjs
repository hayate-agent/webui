import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whenText, finishedRuns } from '../dashboard/public/work-time.js';

test('today shows the time, another day the date and the time, nothing for no time', () => {
  const now = new Date(2026, 11, 2, 18, 0).getTime();
  assert.match(whenText(new Date(2026, 11, 2, 9, 5).getTime(), now, 'de-DE'), /^09:05$/);
  assert.match(whenText(new Date(2026, 11, 1, 23, 59).getTime(), now, 'de-DE'), /^01\.12\.,? 23:59$/);
  assert.match(whenText(new Date(2025, 11, 2, 9, 5).getTime(), now, 'de-DE'), /^02\.12\.,? 09:05$/, 'same day and month last year is not today');
  for (const bad of [undefined, null, 0, -5, NaN, 'x']) assert.equal(whenText(bad, now), '');
});
test('finishedRuns: only finished runs, newest first, equal times keep the agent order', () => {
  const run = (id, state, updatedAt) => ({ id, state, updatedAt });
  assert.deepEqual(finishedRuns([run('a', 'returned', 5), run('live', 'active', 9), run('b', 'interrupted', 7), run('c', 'returned', 5), run('open', 'open', 8), run('d', 'returned')]).map(r => r.id), ['b', 'a', 'c', 'd']);
  assert.deepEqual(finishedRuns(undefined), []);
});
