import test from 'node:test';
import assert from 'node:assert/strict';
import { observation, STALE_AFTER_MS, STALE_AFTER_FAILURES, staleNotice } from '../dashboard/public/work-freshness.js';

test('a list that was just read is fresh; nothing read yet is only stale after failures', () => {
  assert.deepEqual(observation({ now: 1000, okAt: 900 }), { stale: false, since: 900 });
  assert.equal(observation({ now: 1000, okAt: 0, failures: 0 }).stale, false);
  assert.equal(observation({ now: 1000, okAt: 0, failures: STALE_AFTER_FAILURES }).stale, true);
});
test('silence grows old: by time (a poll that hangs) and by failed polls', () => {
  assert.equal(observation({ now: 1000 + STALE_AFTER_MS, okAt: 1000 }).stale, false, 'exactly at the limit is still fresh');
  assert.equal(observation({ now: 1001 + STALE_AFTER_MS, okAt: 1000 }).stale, true);
  assert.equal(observation({ now: 1100, okAt: 1000, failures: STALE_AFTER_FAILURES - 1 }).stale, false, 'a few failed polls are not yet silence');
  assert.equal(observation({ now: 1100, okAt: 1000, failures: STALE_AFTER_FAILURES }).stale, true);
});
test('the notice names the last answer when there was one', () => {
  assert.match(staleNotice(Date.UTC(2026, 11, 2, 11, 0)), /since \d\d:\d\d/);
  assert.equal(staleNotice(0), 'The agent does not answer - the list may be out of date.');
});
