import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkItemsService } from '../server/work-items/service.mjs';
import { memoryStorage, sqliteStorage } from '../server/work-items/storage.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('18 existing items in SQLite: no duplicates on adoption or restart, isolated second project', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'board-'));
  let storage = await sqliteStorage({directory});
  t.after(async()=>{storage.close();await rm(directory,{recursive:true,force:true});});
  const { service,project,change,read }=await setup(storage);
  const other=(await service.run(operator,'create_project',{title:'Other'})).project.ref;
  const foreign=await service.run(operator,'create_task',{title:'unrelated',project:other});
  const otherId=Buffer.from(foreign.task.ref.split('.')[2],'base64url').toString();
  await assert.rejects(change(agent('lead'),'plan',{cards:[{existing:otherId,key:'stolen'}]}),/Unknown/);
  for(let i=0;i<18;i++) await service.run(operator,'create_task',{title:`Existing ${i}`,project});
  const {cards}=await read();
  await change(agent('lead'),'plan',{cards:cards.map((c,i)=>({key:`T${i}`,existing:c.id,after:i?[`T${i-1}`]:[]}))});
  assert.equal((await read()).cards.length,18);
  const before=service.pending('dev');assert.equal(before.length,1);
  storage.close(); storage=await sqliteStorage({directory});
  const reopened=createWorkItemsService({storage,instanceId:'controller-test'});
  reopened.syncAgents(team);
  assert.deepEqual(reopened.pending('dev'),before);
  assert.equal((await reopened.run(operator,'list_tasks',{project:other})).tasks.length,1);
  assert.equal((await reopened.run(operator,'list_tasks',{project})).tasks.length,18);
});

test('replanning preserves satisfied and waiting edges when a prerequisite reopens', async () => {
  const { change, read } = await setup();
  await change(operator, 'configure', { ...config, paused: true });
  await change(operator, 'plan', { cards: [
    { key: 'A', title: 'First' }, { key: 'B', title: 'Second' },
    { key: 'C', title: 'Third', after: ['A', 'B'], worker: 'dev' },
  ] });
  const [a, , c] = (await read()).cards;
  await change(operator, 'move', { id: a.id, lane: 'done' });
  await change(operator, 'plan', { cards: [{ existing: c.id, key: 'C' }] });
  await change(operator, 'move', { id: a.id, lane: 'ready' });
  const updated = (await read()).cards.find((card) => card.id === c.id);
  assert.deepEqual(updated.after.sort(), ['A', 'B']);
  assert.deepEqual(updated.satisfied, []);
  assert.equal(updated.worker, 'dev');
});

const operator = { kind: 'operator' },
  agent = (id) => ({ kind: 'agent', id });
const team = ['lead', 'dev', 'second'].map((id) => ({ id, name: id }));
const config = {
  goal: 'Test the product',
  controller: 'lead',
  workers: ['dev', 'second'],
  limit: 1,
  paused: false,
};
async function setup(storage = memoryStorage()) {
  const service = createWorkItemsService({ storage, instanceId: 'controller-test' });
  service.syncAgents(team);
  const {
    project: { ref: project },
  } = await service.run(operator, 'create_project', { title: 'Alpha' });
  const call = (principal, action, args = {}) =>
    service
      .run(principal, 'invoke_provider_action', { project, action: 'board.' + action, arguments: args })
      .then((x) => x.result);
  const read = () => call(operator, 'read');
  const change = async (principal, action, args) =>
    call(principal, action, { version: (await read()).version, ...args });
  const note = (id, task, text) =>
    service.run(agent(id), 'invoke_provider_action', {
      task,
      action: 'internal.add_comment',
      arguments: { text },
    });
  await change(operator, 'configure', config);
  return { service, project, call, change, note, read };
}

test('controller adopts an existing backlog and creates linked work; evidence, initial acceptance and fan-out', async () => {
  const { service, project, read, change, note } = await setup();
  const { task } = await service.run(operator, 'create_task', { project, title: 'Existing' });
  const existing = (await read()).cards[0].id;
  await change(operator, 'delegate', { brief: 'Split the goal' });
  const plan = service.pending('lead')[0].task;
  assert.equal(plan.extra.board.planning, true);
  await change(agent('lead'), 'plan', {
    cards: [
      { existing, key: 'A' },
      { key: 'B', title: 'Follow-up', after: ['A'] },
    ],
  });
  await note('lead', plan.ref, 'A then B');
  await service.run(agent('lead'), 'complete_task', { task: plan.ref });
  const work = service.pending('dev')[0].task;
  assert.equal(work.ref, task.ref);
  assert.equal(work.extra.board.goal, config.goal);
  assert.equal((await read()).cards.length, 3);
  await assert.rejects(service.run(agent('dev'), 'complete_task', { task: task.ref }), /evidence/);
  await note('dev', task.ref, 'test report 17');
  await service.run(agent('dev'), 'complete_task', { task: task.ref });
  assert.equal(service.pending('dev').length, 0);
  assert.equal(service.pending('lead')[0].task.nativeStatus, 'review');
  await assert.rejects(service.run(agent('dev'), 'complete_task', { task: task.ref }), /controller/);
  await assert.rejects(service.run(agent('lead'), 'complete_task', { task: task.ref }), /review evidence/);
  await note('lead', task.ref, 'Reproduced report 17');
  await service.run(agent('lead'), 'complete_task', { task: task.ref });
  const cards = (await read()).cards;
  assert.equal(cards[0].acceptedBy, 'agent:lead');
  assert.equal(cards[2].lane, 'in_progress');
  assert.equal(service.pending('dev').length, 1);
  assert.equal(service.pending('dev')[0].task.title, 'Follow-up');
});

test('invalid bulk plans roll back, references never cross project scopes, workers cannot plan or self-approve', async () => {
  const { service, read, project, change, call } = await setup();
  const cards = [
    { key: 'A', title: 'a', after: ['B'] },
    { key: 'B', title: 'b', after: ['A'] },
  ];
  await assert.rejects(change(operator, 'plan', { cards }), /Cyclic/);
  await assert.rejects(change(agent('dev'), 'plan', { cards }), /controller/);
  await assert.rejects(change(operator, 'plan', { cards: [{ existing: 'foreign', key: 'A' }] }), /Unknown/);
  assert.equal((await read()).cards.length, 0);
  await change(operator, 'plan', { cards: [{ key: 'X', title: 'one' }] });
  await assert.rejects(call(operator, 'plan', { version: 1, cards: [] }), /changed/);
  const task = service.pending('dev')[0].task.ref;
  await assert.rejects(
    service.run(agent('dev'), 'invoke_provider_action', {
      task,
      action: 'internal.set_status',
      arguments: { status: 'done' },
    }),
    /Managed/,
  );
  await assert.rejects(service.run(agent('second'), 'set_task_assignees', { task, assignees: [] }), /managed/i);
  await service.run(operator, 'invoke_provider_action', {
    project,
    action: 'webui.set_project_acl',
    arguments: { entries: [{ principal: 'operator', permissions: ['read'] }] },
  });
  await assert.rejects(call(agent('lead'), 'read'), /controller/);
  assert.equal(service.pending('dev').length, 0);
});

test('existing in-flight work is adopted without an extra wake; blocked work reaches controller once', async () => {
  const { service, project, read, change } = await setup();
  const { users } = await service.run(operator, 'list_assignable_users', { text: 'dev' });
  await service.run(operator, 'create_task', { title: 'Running', project, assignees: [users[0].ref] });
  const id = (await read()).cards[0].id;
  const original = service.pending('dev')[0].id;
  await change(agent('lead'), 'plan', { cards: [{ existing: id, key: 'running' }] });
  assert.deepEqual(
    service.pending('dev').map((e) => e.id),
    [original],
  );
  await change(agent('dev'), 'move', { id, lane: 'blocked', note: 'missing approved fixture' });
  assert.equal(service.pending('lead').length, 1);
  await change(agent('lead'), 'move', { id, lane: 'ready', note: 'fixture supplied' });
  assert.equal(service.pending('dev').length, 1);
  assert.equal(service.pending('lead').length, 0);
});

test('controller cannot discard active implementation before worker submission', async () => {
  const { service, read, change } = await setup();
  await change(agent('lead'), 'plan', { cards: [{ key: 'one', title: 'first' }] });
  const before = await read();
  const id = before.cards[0].id;
  const pending = service.pending('dev');
  for (const lane of ['ready', 'backlog', 'blocked', 'rejected']) {
    await assert.rejects(
      change(agent('lead'), 'move', { id, lane, note: 'controller feedback' }),
      /Active work must be submitted or blocked by its worker/,
    );
    assert.deepEqual(await read(), before);
    assert.deepEqual(service.pending('dev'), pending);
    assert.equal(service.pending('second').length, 0);
  }
  await change(agent('dev'), 'move', { id, lane: 'review', note: 'evidence' });
  await change(agent('lead'), 'move', { id, lane: 'ready', note: 'please revise' });
  assert.equal((await read()).cards[0].lane, 'in_progress');
  assert.equal(service.pending('dev').length, 1);
});

test('dispatch budget survives repeated roster sync; exhausted budget never blocks acceptance', async () => {
  const { service, read, change } = await setup();
  await change(operator, 'configure', { ...config, budget: 1 });
  await change(agent('lead'), 'plan', {
    cards: [
      { key: 'one', title: 'first' },
      { key: 'two', title: 'next' },
    ],
  });
  const id = (await read()).cards[0].id;
  await change(agent('dev'), 'move', { id, lane: 'review', note: 'tests passed' });
  await change(agent('lead'), 'move', { id, lane: 'done', note: 'verified' });
  service.syncAgents(team);
  const snapshot = await read();
  assert.equal(snapshot.budget, 0);
  assert.equal(snapshot.cards[0].lane, 'done');
  assert.equal(snapshot.cards[1].lane, 'ready');
  assert.equal(service.pending('dev').length, 0);
});

test('versions advance across dispatching transitions and budget cannot be restored by a stale version', async () => {
  const { read, change, call } = await setup();
  await change(operator, 'configure', { ...config, budget: 2 });
  const planned = await change(agent('lead'), 'plan', { cards: [
    { key: 'one', title: 'first' }, { key: 'two', title: 'second' }, { key: 'three', title: 'third' },
  ] });
  let board = await read();
  assert.equal(planned.version, board.version);
  assert.equal(board.budget, 1);
  const stale = board.version;
  const moved = await change(operator, 'move', { id: board.cards[0].id, lane: 'done' });
  board = await read();
  assert.equal(moved.version, board.version);
  assert.ok(board.version > stale);
  assert.equal(board.budget, 0);
  assert.equal(board.cards[1].lane, 'in_progress');
  await assert.rejects(call(operator, 'configure', { ...config, budget: 2, version: stale }), /changed/);
  await change(operator, 'move', { id: board.cards[1].id, lane: 'done' });
  board = await read();
  assert.equal(board.budget, 0);
  assert.equal(board.cards[2].lane, 'ready');
});

test('paused board, reconnects, human rejection and reopening do not duplicate deliveries', async () => {
  const { service, read, change } = await setup();
  await change(operator, 'configure', { ...config, paused: true });
  await change(operator, 'plan', {
    cards: [
      { key: 'one', title: 'first' },
      { key: 'two', title: 'second', after: ['one'] },
    ],
  });
  assert.equal(service.pending('dev').length, 0);
  await change(operator, 'configure', config);
  const id = (await read()).cards[0].id;
  const original = service.pending('dev')[0].id;
  await change(operator, 'move', { id, lane: 'rejected' });
  assert.equal(service.pending('dev').length, 0);
  await change(operator, 'move', { id, lane: 'ready' });
  for (let i = 0; i < 5; i++) service.syncAgents(team);
  assert.equal(service.pending('dev').length, 1);
  assert.notEqual(service.pending('dev')[0].id, original);
  await change(operator, 'move', { id, lane: 'done', note: 'manual acceptance' });
  assert.equal((await read()).cards[1].lane, 'in_progress');
});
