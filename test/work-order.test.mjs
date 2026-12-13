import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobOutcome } from '../dashboard/public/workspace-job-controls.js';
import { visibleWork, isMainThread, summary, cardState, stepState, isOpenOrder, headerCount } from '../dashboard/public/work-order.js';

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

test('dispatcher sub-tasks of one dispatch form an ordered checklist with role and model', async () => {
  const { dispatchChecklists, stepLabel } = await import('../dashboard/public/work-order.js');
  const d = 'c0ffee00-1111-2222-3333-444444444444';
  const worker = (id, step, role, state, model) => ({ id, source: 'worker', dispatchId: d, step, role, state, model, tasks: [] });
  const groups = dispatchChecklists([
    worker('w3', 1, 'high', 'active', 'anthropic/claude-opus-5-5'),
    worker('w2', 0, 'simple', 'returned', 'anthropic/claude-haiku-5-5'),
    worker('w1', 0, 'simple', 'failed', 'anthropic/claude-haiku-5-5'), // an older attempt of step 0
    { id: 'r', source: 'router', dispatchId: d, state: 'returned', tasks: [] },
    { id: 'legacy', source: 'worker', dispatchId: d, state: 'active', tasks: [] },
    worker('bad', 2, 'root', 'active', 'x'),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].steps.map(step => [step.id, step.step, stepLabel(step), step.state]), [
    ['w2', 0, 'simple · claude-haiku-5-5', 'returned'], ['w3', 1, 'high · claude-opus-5-5', 'active']]);
  assert.deepEqual(groups[0].steps[0].attempts.map(item => item.id), ['w2', 'w1'], 'an older attempt belongs to its step, not a loose card');
  const [reordered] = dispatchChecklists([{ ...worker('old', 0, 'simple', 'failed', 'a/x'), updatedAt: 1 }, { ...worker('new', 0, 'medium', 'returned', 'a/y'), updatedAt: 2 }]);
  assert.equal(reordered.steps[0].id, 'new', 'the newest attempt wins whatever the list order');
  assert.deepEqual(reordered.steps[0].attempts.map(item => item.id).sort(), ['new', 'old']);
  assert.equal(stepLabel({ role: 'medium' }), 'medium');
  assert.deepEqual(dispatchChecklists(undefined), []);
});
test('a dispatch checklist shows what each step does and the planned steps that have not started yet', async () => {
  const { dispatchChecklists, stepLabel } = await import('../dashboard/public/work-order.js');
  const d = 'c0ffee00-1111-2222-3333-555555555555';
  const plan = { title: 'Analysiere die Repos', mode: 'sequential', steps: [
    { id: 0, index: 0, role: 'simple', title: 'Read the core repo', state: 'done' },
    { id: 1, index: 1, role: 'high', title: 'Find the root cause', state: 'running' },
    { id: 2, index: 2, role: 'medium', title: 'Fix it', state: 'pending' },
    { id: 3, index: 3, role: 'root', title: 'bad', state: 'pending' }] };
  const [group] = dispatchChecklists([
    { id: 'w2', source: 'worker', dispatchId: d, step: 1, role: 'high', state: 'active', model: 'a/claude-opus-5-5', stepTitle: 'Find the   root cause', stepIndex: 1, updatedAt: 2, dispatchPlan: plan, tasks: [] },
    { id: 'w1', source: 'worker', dispatchId: d, step: 0, role: 'simple', state: 'returned', model: 'a/claude-haiku-5-5', updatedAt: 1, tasks: [] },
  ]);
  assert.deepEqual(group.plan, { title: 'Analysiere die Repos', mode: 'sequential' });
  const [long] = dispatchChecklists([{ id: 'w9', source: 'worker', dispatchId: d, step: 9, role: 'simple', state: 'active', tasks: [],
    dispatchPlan: { title: 'L', mode: 'sequential', completedEarlier: 8, steps: [{ id: 9, index: 8, role: 'simple', title: 'next', state: 'running' }] } }]);
  assert.equal(long.plan.completedEarlier, 8, 'archived steps are counted');
  assert.deepEqual(group.steps.map(step => [step.index, step.title, stepLabel(step), step.state, step.planned === true]), [
    [0, 'Read the core repo', 'simple · claude-haiku-5-5', 'returned', false],
    [1, 'Find the root cause', 'high · claude-opus-5-5', 'active', false],
    [2, 'Fix it', 'medium', 'pending', true]], 'the role the Dispatcher chose is visible before the step runs; invalid plan steps are dropped');
  const [parallel] = dispatchChecklists([
    { id: 'm1', source: 'worker', dispatchId: d, step: 0, role: 'simple', state: 'active', parallel: true, stepTitle: 'part A', tasks: [],
      dispatchPlan: { title: 'T', mode: 'parallel', steps: [{ id: 0, index: 0, role: 'simple', title: 'part A', state: 'running' }, { id: 1, index: 1, role: 'medium', title: 'part B', state: 'running' }] } }]);
  assert.equal(parallel.plan.mode, 'parallel');
  assert.deepEqual(parallel.steps.map(step => [step.title, step.parallel, step.state]), [['part A', true, 'active'], ['part B', true, 'active']]);
});
test('the header counts only what the Agents tab lists: no job runs, no jobs, no orders; a run of any source is listed', () => {
  const call = state => ({ id: state, label: 'bash', state });
  const records = [
    { id: 't', source: 'turn', state: 'active', tasks: [call('running')] },
    { id: 'x', source: 'unknown-new', state: 'active', tasks: [call('running'), call('completed')] },
    { id: 'j', source: 'job-run', state: 'active', tasks: [call('running')] },
    { id: 'b', backgroundJob: true, state: 'active', tasks: [call('running')] },
  ];
  assert.equal(summary(records), 'Tool calls: 2 running · 1/3 done');
  assert.equal(summary([{ id: 'n', source: 'turn', state: 'active' }]), '', 'a record without tasks does not break the count');
});

test('the header counts agent runs, never the open background jobs', () => {
  const jobs = Array.from({ length: 5 }, (_, i) => ({ id: 'j' + i, backgroundJob: true, state: 'open', jobState: 'held', tasks: [] }));
  assert.equal(headerCount(jobs, 'agents'), '', 'five held jobs and no run: nothing to count in Agents');
  assert.equal(headerCount(jobs, 'jobs'), '5 open', 'the Jobs tab counts its own open jobs');
  const runs = [{ id: 'm', source: 'turn', state: 'active', tasks: [] }, { id: 'w', source: 'worker', state: 'active', tasks: [] }, { id: 'r', source: 'job-run', state: 'active', tasks: [] }, ...jobs];
  assert.equal(headerCount(runs, 'agents'), '2 active', 'Main + worker; the job run belongs to the Jobs tab');
  assert.equal(headerCount([...runs, { id: 'c', source: 'worker', state: 'active', tasks: [{ state: 'running' }] }], 'agents'), 'Tool calls: 1 running · 0/1 done');
  assert.equal(headerCount([{ id: 'o', kind: 'order', source: 'order', state: 'open', tasks: [] }], 'agents'), '', 'a legacy order is not an agent run');
});
