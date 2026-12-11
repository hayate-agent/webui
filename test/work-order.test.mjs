import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobOutcome } from '../dashboard/public/workspace-job-controls.js';
import { visibleWork, isMainThread, summary, cardState, stepState, isOpenOrder } from '../dashboard/public/work-order.js';

test('an active worker or Stop button does not turn order plan items into live steps', () => {
  const task = { state: 'running' };
  const record = { kind: 'order', state: 'active', orderId: 'o', runtime: 'Worker aktiv', actions: ['stop'], tasks: [task, task] };
  const live = { kind: 'run', state: 'active', tasks: [task, { state: 'completed' }] };
  assert.equal(stepState(record, task), 'in-progress');
  assert.equal(stepState({ ...record, state: 'open', actions: ['start'] }, task), 'in-progress');
  assert.equal(stepState(live, task), 'running');
  assert.equal(summary([record]), '');
  assert.equal(summary([record, live]), 'Tool calls: 1 running · 1/2 done');
});

const run = (id, source, state = 'active') => ({ id, source, state, tasks: [] });
test('Main is first in the generic run list; non-Main runs retain their input order', () => {
  const { active } = visibleWork([run('s1', 'subagent'), run('m1', 'main'), run('s2', 'subagent'), run('t', 'turn'), run('r', 'router')]);
  assert.deepEqual(active.map(item => item.id), ['m1', 't', 's1', 's2', 'r']);
});
test('finished runs: the newest are kept (the main thread does not push a newer subagent run out), then shown main thread first', () => {
  const { done, hidden } = visibleWork([run('s1', 'subagent', 'returned'), run('m', 'main', 'returned'), run('s2', 'subagent', 'returned'), run('t', 'turn', 'returned')], { finished: 3 });
  assert.deepEqual(done.map(item => item.id), ['m', 's1', 's2']); assert.equal(hidden, 1);
});
test('only turn and main are the main thread; dispatcher runs are separate', () => {
  assert.deepEqual(['turn', 'main', 'router', 'subagent', undefined, 'x'].map(source => isMainThread({ source })), [true, true, false, false, false, false]);
  assert.equal(isMainThread(null), false);
});
test('job controls reflect observed transitions, not transport acceptance or matching old jobs', () => {
  const planned = { id: 'one', goal: 'Check CI', jobState: 'scheduled' };
  const args = { value: 'Check CI' };
  assert.equal(jobOutcome('schedule', args, undefined, planned, new Set(['one'])), undefined);
  assert.match(jobOutcome('schedule', args, undefined, planned), /scheduled/);
  assert.equal(jobOutcome('pause', args, planned, planned), undefined);
  const paused = { ...planned, jobState: 'paused' };
  assert.equal(jobOutcome('pause', args, planned, paused), 'Job paused.');
  assert.match(jobOutcome('resume', args, paused, planned), /resumed/);
  assert.equal(jobOutcome('stop', args, paused, undefined), undefined);
  assert.equal(jobOutcome('stop', args, paused, { ...planned, jobState: 'ended' }), 'Job ended.');
});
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
import { panelSections, orderOfRun, hasKinds } from '../dashboard/public/work-order.js';
test('Agents separates explicit jobs, live Main, and queued/running workers without relabeling stale orders', () => {
  const records = [
    { id: 'turn', kind: 'run', source: 'turn', state: 'active', order: 'o-old', tasks: [] },
    { id: 'run-1', kind: 'run', source: 'turn', state: 'returned', order: 'o-new', tasks: [] },
    { id: 'order-o-new', kind: 'order', source: 'main', state: 'open', orderId: 'o-new', goal: 'Same text', actions: ['stop', 'done'], tasks: [] },
    { id: 'job-o-old', kind: 'job', backgroundJob: true, source: 'job', state: 'open', jobId: 'o-old', goal: 'Same text', jobState: 'scheduled', tasks: [] },
    { id: 'job-o-done', kind: 'job', backgroundJob: true, source: 'job', state: 'returned', jobId: 'o-done', tasks: [] },
    { id: 'worker-queued', kind: 'run', source: 'worker', state: 'queued', tasks: [] },
    { id: 'worker-running', kind: 'run', source: 'worker', state: 'active', tasks: [] },
  ];
  assert.ok(hasKinds(records));
  const { sections, runs } = panelSections(records);
  assert.deepEqual(sections.map(s => [s.heading, s.records.map(r => r.id)]), [
    ['Open jobs', ['job-o-old']], ['Recently finished jobs', ['job-o-done']], ['Main thread', ['turn']],
    ['Worker runs · background', ['worker-queued', 'worker-running']], ['Runs · running', []], ['Runs · recently finished', ['run-1']]]);
  assert.deepEqual(runs.map(r => r.id), ['turn', 'run-1', 'worker-queued', 'worker-running']);
  assert.equal(orderOfRun(records[0], records).jobId, 'o-old', 'linked by ID even with the same text');
  assert.equal(orderOfRun(records[1], records), undefined, 'legacy order never linked as a job');
  assert.equal(orderOfRun({ kind: 'run', order: 'missing' }, records), undefined);
  const legacy = panelSections([{ id: 'a', source: 'turn', state: 'active', tasks: [] }]);
  assert.deepEqual(legacy.sections.map(s => s.heading), ['Running', 'Recently finished']);
});
