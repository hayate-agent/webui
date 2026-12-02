import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleWork, isMainThread } from '../dashboard/public/work-order.js';

const run = (id, source, state = 'active') => ({ id, source, state, tasks: [] });
test('the main thread (turn, own plan, dispatcher) is first in its section, subagents follow, each group keeps the agent\'s order', () => {
  const { active } = visibleWork([run('s1', 'subagent'), run('m1', 'main'), run('s2', 'subagent'), run('t', 'turn'), run('r', 'router')]);
  assert.deepEqual(active.map(item => item.id), ['m1', 't', 'r', 's1', 's2']);
});
test('finished runs: the newest are kept (the main thread does not push a newer subagent run out), then shown main thread first', () => {
  const { done, hidden } = visibleWork([run('s1', 'subagent', 'returned'), run('m', 'main', 'returned'), run('s2', 'subagent', 'returned'), run('t', 'turn', 'returned')], { finished: 3 });
  assert.deepEqual(done.map(item => item.id), ['m', 's1', 's2']); assert.equal(hidden, 1);
});
test('only turn, main and router are the main thread; malformed records are not', () => {
  assert.deepEqual(['turn', 'main', 'router', 'subagent', undefined, 'x'].map(source => isMainThread({ source })), [true, true, true, false, false, false]);
  assert.equal(isMainThread(null), false);
});
