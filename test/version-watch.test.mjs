import test from 'node:test';
import assert from 'node:assert/strict';
import { createVersionWatch } from '../dashboard/public/version-watch.js';

const harness = (answers, { visible = true } = {}) => {
  const seen = []; let ticks; let index = 0, vis = visible;
  const watch = createVersionWatch({
    fetchInfo: async () => { const next = answers[Math.min(index++, answers.length - 1)]; if (next instanceof Error) throw next; return next; },
    onNewer: info => seen.push(info.revision), visible: () => vis, timers: { set: fn => { ticks = fn; return 1; }, clear: () => { ticks = undefined; } },
  });
  return { watch, seen, tick: () => ticks?.(), show: value => { vis = value; } };
};

test('a changed revision is announced exactly once', async () => {
  const h = harness([{ revision: 'a' }, { revision: 'a' }, { revision: 'b' }, { revision: 'c' }]); h.watch.start();
  await h.watch.check();                          // learns the revision this page runs (a)
  await h.watch.check(); assert.deepEqual(h.seen, [], 'same revision: nothing');
  await h.watch.check(); assert.deepEqual(h.seen, ['b'], 'new revision: announced');
  await h.watch.check(); assert.deepEqual(h.seen, ['b'], 'and never again');
});
test('the revision the page started with is the baseline', async () => {
  const h = harness([{ revision: 'b' }]); h.watch.start('a');
  await h.watch.check(); assert.deepEqual(h.seen, ['b']);
});
test('unreadable or failed answers conclude nothing and do not break later checks', async () => {
  const h = harness([{}, { revision: 7 }, new Error('offline'), { revision: 'a' }, { revision: 'b' }]); h.watch.start('a');
  for (let i = 0; i < 4; i++) await h.watch.check();
  assert.deepEqual(h.seen, [], 'no revision / not a string / error / same');
  await h.watch.check(); assert.deepEqual(h.seen, ['b']);
});
test('a hidden tab does not ask; the timer asks', async () => {
  const h = harness([{ revision: 'b' }], { visible: false }); h.watch.start('a');
  await h.tick(); assert.deepEqual(h.seen, [], 'hidden');
  h.show(true); await h.tick(); assert.deepEqual(h.seen, ['b'], 'visible again: the timer found it');
});
test('two overlapping checks ask once', async () => {
  let calls = 0; const pending = [];
  const watch = createVersionWatch({ fetchInfo: () => { calls++; return new Promise(resolve => { pending.push(() => resolve({ revision: 'b' })); }); }, onNewer: () => {}, visible: () => true, timers: { set: () => 1, clear() {} } }); watch.start('a');
  const first = watch.check(), second = watch.check();
  for (const release of pending) release();       // every asked request is answered: the test can never hang
  await Promise.all([first, second]); assert.equal(calls, 1);
});
