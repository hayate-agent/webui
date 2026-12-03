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
import { cardState, stepState, isOpenOrder } from '../dashboard/public/work-order.js';
const order = (state, actions, extra = {}) => ({ id: 'r', source: 'turn', state, orderId: 'o1', actions, tasks: [], ...extra });
test('an order that is still open stays open when its turn has finished (it waits; it is not "finished")', () => {
  assert.equal(cardState(order('returned', ['stop', 'done'])), 'open');
  assert.equal(cardState(order('returned', ['start', 'done'])), 'open');
  assert.equal(cardState(order('returned', [])), 'returned', 'no actions = not an open order');
  assert.equal(cardState({ id: 'x', source: 'turn', state: 'returned', actions: ['done'] }), 'returned', 'no order id = a plain run');
  assert.equal(cardState(order('active', ['stop'])), 'active');
  assert.equal(cardState(order('interrupted', ['start', 'done'])), 'open');
  assert.ok(isOpenOrder(order('returned', ['done'])) && !isOpenOrder(order('returned', [])));
});
test('an open order stays in the running section, not under "Recently finished"', () => {
  const { active, done } = visibleWork([order('returned', ['stop', 'done']), run('p', 'turn', 'returned')]);
  assert.deepEqual(active.map(item => item.id), ['r']); assert.deepEqual(done.map(item => item.id), ['p']);
});
test('a step is not "running" when its order is held (no stop on offer) and the turn is over', () => {
  const held = order('returned', ['start', 'done']), running = order('returned', ['stop', 'done']);
  assert.equal(stepState(held, { state: 'running' }), 'pending');
  assert.equal(stepState(running, { state: 'running' }), 'running');
  assert.equal(stepState(order('active', ['start']), { state: 'running' }), 'running', 'a live turn keeps its running step');
  assert.equal(stepState(held, { state: 'completed' }), 'completed');
  assert.equal(stepState(run('p', 'turn', 'returned'), { state: 'running' }), 'running', 'plain run unchanged');
});
