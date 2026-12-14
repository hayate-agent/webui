import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkItemsService } from '../server/work-items/service.mjs';
import { memoryStorage, sqliteStorage } from '../server/work-items/storage.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('18 existing items in SQLite: no duplicates on adoption or restart, isolated second project', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'board-'));
  let storage = await sqliteStorage({ directory });
  t.after(async () => {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { service, project, change, read } = await setup(storage);
  const other = (await service.run(operator, 'create_project', { title: 'Other' })).project.ref;
  const foreign = await service.run(operator, 'create_task', { title: 'unrelated', project: other });
  const otherId = Buffer.from(foreign.task.ref.split('.')[2], 'base64url').toString();
  await assert.rejects(
    change(agent('lead'), 'plan', { cards: [{ existing: otherId, key: 'stolen' }] }),
    /Unknown/,
  );
  for (let i = 0; i < 18; i++) await service.run(operator, 'create_task', { title: `Existing ${i}`, project });
  const { cards } = await read();
  await change(agent('lead'), 'plan', {
    cards: cards.map((c, i) => ({ key: `T${i}`, existing: c.id, after: i ? [`T${i - 1}`] : [] })),
  });
  assert.equal((await read()).cards.length, 18);
  const before = service.pending('dev');
  assert.equal(before.length, 1);
  storage.close();
  storage = await sqliteStorage({ directory });
  const reopened = createWorkItemsService({ storage, instanceId: 'controller-test' });
  reopened.syncAgents(team);
  assert.deepEqual(reopened.pending('dev'), before);
  assert.equal((await reopened.run(operator, 'list_tasks', { project: other })).tasks.length, 1);
  assert.equal((await reopened.run(operator, 'list_tasks', { project })).tasks.length, 18);
});

test('replanning preserves satisfied and waiting edges when a prerequisite reopens', async () => {
  const { change, read } = await setup();
  await change(operator, 'configure', { ...config, paused: true });
  await change(operator, 'plan', {
    cards: [
      { key: 'A', title: 'First' },
      { key: 'B', title: 'Second' },
      { key: 'C', title: 'Third', after: ['A', 'B'], worker: 'dev' },
    ],
  });
  const [a, , c] = (await read()).cards;
  await change(operator, 'move', { id: a.id, lane: 'done' });
  await change(operator, 'plan', { cards: [{ existing: c.id, key: 'C' }] });
  await change(operator, 'plan', { cards: [{ existing: c.id, key: 'C', after:['A','B'] }] });
  await change(operator, 'move', { id: a.id, lane: 'ready' });
  const updated = (await read()).cards.find((card) => card.id === c.id);
  assert.deepEqual(updated.after.sort(), ['A', 'B']);
  assert.deepEqual(updated.satisfied, []);
  assert.equal(updated.worker, 'dev');
});

test('project lifecycle is operator-only, archived data is read-only and deletion is scoped',async()=>{
  const {service,project,change,read}=await setup();
  await change(operator,'plan',{cards:[{key:'test',title:'Keep until deleted'}]});
  await assert.rejects(change(agent('lead'),'lifecycle',{operation:'archive'}));
  await assert.rejects(change(operator,'lifecycle',{operation:'delete',confirm:'Alpha'}));
  await change(operator,'lifecycle',{operation:'archive'});
  assert.equal((await read()).archived,true);assert.equal(service.pending('dev').length,0);
  await assert.rejects(service.run(operator,'create_task',{project,title:'no'}));
  await change(operator,'lifecycle',{operation:'restore'});
  assert.equal((await read()).cards.length,1);assert.equal((await read()).paused,true);
  await change(operator,'lifecycle',{operation:'archive'});
  await assert.rejects(change(operator,'lifecycle',{operation:'delete',confirm:'Other'}));
  await change(operator,'lifecycle',{operation:'delete',confirm:'Alpha'});
  await assert.rejects(read());
  assert.equal((await service.run(operator,'list_projects')).projects.length,1);
  assert.equal((await service.run(operator,'list_tasks')).tasks.length,0);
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
async function setup(storage = memoryStorage(), now = Date.now) {
  const service = createWorkItemsService({ storage, instanceId: 'controller-test', now });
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

test('backend nudges a stale project once per state, not per tick, including after restart',async()=>{
  let time=Date.now();const storage=memoryStorage();
  const {service,change,read,note}=await setup(storage,()=>time);
  await change(operator,'configure',{...config,limit:2,remindMinutes:5});
  await change(operator,'plan',{cards:[{key:'one',title:'One'},{key:'two',title:'Two'}]});
  const worker=service.pending('dev')[0];
  service.supervise();assert.equal(service.pending('lead').length,0);
  time+=300001;service.supervise();service.supervise();
  const reminders=service.pending('lead');assert.equal(reminders.length,1);
  for(const card of (await read()).cards.filter(c=>!c.reminder))assert.ok(reminders[0].task.description.includes(card.id));
  const task=reminders[0].task.ref;await note('lead',task,'Checked');await service.run(agent('lead'),'complete_task',{task});
  time+=600000;
  const restored=createWorkItemsService({storage,instanceId:'controller-test',now:()=>time});
  restored.supervise();assert.equal(restored.pending('lead').length,0);
  await note('dev',worker.task.ref,'new evidence');time+=300001;restored.supervise();
  assert.equal(restored.pending('lead').length,1);assert.equal((await read()).cards.length,3);
  assert.equal(restored.pending('dev')[0].id,worker.id);
});

test('reminders include ready cards with completed dependencies but exclude unresolved dependencies',async()=>{
  let time=Date.now();const storage=memoryStorage();
  const {service,change,read}=await setup(storage,()=>time);
  await change(operator,'configure',{...config,remindMinutes:5});
  await change(operator,'plan',{cards:[{key:'A',title:'Prerequisite'},{key:'B',title:'Eligible',after:['A']},{key:'C',title:'Waiting',after:['B']}]});
  const cards=(await read()).cards, a=cards.find(c=>c.key==='A'), b=cards.find(c=>c.key==='B'), c=cards.find(c=>c.key==='C');
  // Model an older persisted board whose completed dependency remains in `after`.
  const task=storage.get(service.connection,'task',a.id);
  storage.put(service.connection,'task',a.id,{...task,completed:true,nativeStatus:'done'});
  time+=300001;service.supervise();
  const reminder=service.pending('lead')[0].task.description;
  assert.ok(reminder.includes(b.id));
  assert.ok(!reminder.includes(c.id));
});

test('archiving allows existing work to submit evidence but does not dispatch the reviewer',async()=>{
 const {service,change,note,read}=await setup();
 await change(operator,'plan',{cards:[{key:'x',title:'Work'}]});
 const task=service.pending('dev')[0].task.ref;
 await change(operator,'lifecycle',{operation:'archive'});
 await note('dev',task,'done');await service.run(agent('dev'),'complete_task',{task});
 assert.equal((await read()).cards[0].lane,'review');assert.equal(service.pending('lead').length,0);
});

test('identical feedback on different submissions is not a permanent retry limit',async()=>{
 const {change,read}=await setup();await change(operator,'plan',{cards:[{key:'x',title:'Work'}]});
 const id=(await read()).cards[0].id;
 for(let i=0;i<4;i++){
  await change(agent('dev'),'move',{id,lane:'review',note:`attempt ${i}`});
  await change(agent('lead'),'move',{id,lane:'ready',note:'fix validation'});
 }
 assert.equal((await read()).cards[0].lane,'in_progress');
});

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

test('legacy start limits never block successor dispatch' , async () => {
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
  assert.equal(snapshot.budget, undefined);
  assert.equal(snapshot.cards[0].lane, 'done');
  assert.equal(snapshot.cards[1].lane, 'in_progress');
  assert.equal(service.pending('dev').length, 1);
});

test('versions advance and old clients cannot reinstate limits' , async () => {
  const { read, change, call } = await setup();
  await change(operator, 'configure', { ...config, budget: 2 });
  const planned = await change(agent('lead'), 'plan', {
    cards: [
      { key: 'one', title: 'first' },
      { key: 'two', title: 'second' },
      { key: 'three', title: 'third' },
    ],
  });
  let board = await read();
  assert.equal(planned.version, board.version);
  assert.equal(board.budget, undefined);
  const stale = board.version;
  const moved = await change(operator, 'move', { id: board.cards[0].id, lane: 'done' });
  board = await read();
  assert.equal(moved.version, board.version);
  assert.ok(board.version > stale);
  assert.equal(board.budget, undefined);
  assert.equal(board.cards[1].lane, 'in_progress');
  await assert.rejects(call(operator, 'configure', { ...config, budget: 2, version: stale }), /changed/);
  await change(operator, 'move', { id: board.cards[1].id, lane: 'done' });
  board = await read();
  assert.equal(board.budget, undefined);
  assert.equal(board.cards[2].lane, 'in_progress');
});

test('only new material CI evidence reactivates a blocked controller, with a durable cap', async () => {
  const { service, project, change, read, call } = await setup();
  const pid = Buffer.from(project.split('.')[2], 'base64url').toString();
  await change(operator, 'plan', { cards: [{ key: 'test', title: 'test' }] });
  const id = (await read()).cards[0].id;
  const snapshot = {
    url: 'https://forgejo.example/team/repo/pulls/7',
    sha: 'a'.repeat(40),
    state: 'open',
    ci: 'pending',
    review: 'missing',
    comments: 0,
  };
  assert.throws(() => service.recordEvidence('other', id, snapshot), /Wrong project/);
  service.recordEvidence(pid, id, snapshot);
  await change(agent('dev'), 'move', { id, lane: 'blocked', note: 'CI pending' });
  service.ack(service.pending('lead')[0].id);
  assert.equal(service.recordEvidence(pid, id, snapshot), false);
  service.recordEvidence(pid, id, { ...snapshot, comments: 1 });
  assert.equal(service.pending('lead').length, 0);
  service.recordEvidence(pid,id,{...snapshot,ci:'failure'});
  assert.equal(service.pending('lead').length,0); // acceptance of delivery is not completion
  const stale=(await read()).version-1;
  const observed=await call(agent('lead'),'move',{version:stale,id,lane:'blocked',note:'Waiting on CI'});
  assert.equal(observed.retained,true);
  assert.equal(observed.evidence.ci,'failure');
  await assert.rejects(call(agent('lead'),'move',{version:stale,id,lane:'ready',note:'Retry'}),/changed/);
  service.recordEvidence(pid,id,{...snapshot,ci:'pending'});
  const hold=await change(agent('lead'),'move',{id,lane:'ready',note:'Retry'});
  assert.equal((await read()).cards[0].lane,'blocked');
  assert.equal(hold.retained,true);
  assert.equal(hold.evidence.ci,'pending');
  assert.equal(service.pending('lead').length,0);
  await assert.rejects(change(operator,'move',{id,lane:'done'}),/Pending evidence/);
  const ref=(await service.run(operator,'list_tasks',{project})).tasks[0].ref;
  await assert.rejects(service.run(agent('lead'),'complete_task',{task:ref}),/Pending evidence/);
  assert.equal((await read()).cards[0].pendingEvidence,hold.acknowledgeEvidence);
  await change(agent('lead'),'move',{id,lane:'blocked',note:'Failure confirmed',acknowledgeEvidence:hold.acknowledgeEvidence});
  service.recordEvidence(pid,id,{...snapshot,ci:'success'});
  const wake=service.pending('lead')[0].id;
  service.recordEvidence(pid,id,{...snapshot,ci:'failure'});
  assert.deepEqual(service.pending('lead').map(e=>e.id),[wake]);
  const second=await change(agent('lead'),'move',{id,lane:'blocked',note:'Await retry'});
  await change(agent('lead'),'move',{id,lane:'blocked',note:'Failure confirmed',acknowledgeEvidence:second.acknowledgeEvidence});
  service.recordEvidence(pid,id,{...snapshot,ci:'success'});
  assert.equal(service.pending('lead').length, 1);
  const state = await read();
  assert.equal(state.budget, undefined);
  assert.equal(state.cards[0].recoveries, 2);
  assert.equal(state.cards[0].lane, 'blocked');
  assert.equal(state.cards[0].evidence.ci, 'success');
  service.recordEvidence(pid,id,{...snapshot,ci:'failure'});
  service.syncAgents(team.filter(a=>a.id!=='lead'));
  await assert.rejects(change(agent('dev'),'release',{id,note:'not operator'}));
  await change(operator,'release',{id,note:'controller offline'});
  await change(operator,'configure',{...config,controller:'second',workers:['dev']});
  const parked=(await read()).cards[0];
  assert.equal(parked.evidence.ci,'failure');assert.deepEqual(parked.assignees,[]);
});

for (const released of [false,true]) test(`first terminal snapshot reaches blocked owner (released=${released})`,async()=>{
  const {service,project,change,read}=await setup();
  const pid=Buffer.from(project.split('.')[2],'base64url').toString();
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const id=(await read()).cards[0].id;
  await change(agent('dev'),'move',{id,lane:'blocked',note:'CI'});
  service.ack(service.pending('lead')[0].id,{streamId:'s',messageId:'m'});
  if(released)await change(agent('lead'),'move',{id,lane:'blocked',note:'Await CI'});
  service.recordEvidence(pid,id,{url:'https://forge.example/x/y/pulls/7',sha:'a'.repeat(40),state:'open',ci:'success',review:'missing',comments:0});
  assert.equal(service.handoffs().length,released?0:1);
  assert.equal(service.pending('lead').length,released?1:0);
});

test('late evidence survives until the owning session settles and handoff is exactly once',async()=>{
  const {service,project,change,read}=await setup();
  const pid=Buffer.from(project.split('.')[2],'base64url').toString();
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const id=(await read()).cards[0].id;
  const data={url:'https://forge.example/x/y/pulls/7',sha:'a'.repeat(40),state:'open',ci:'pending',review:'missing',comments:0};
  service.recordEvidence(pid,id,data);
  await change(agent('dev'),'move',{id,lane:'blocked',note:'CI'});
  service.ack(service.pending('lead')[0].id,{streamId:'s',messageId:'m'});
  service.recordEvidence(pid,id,{...data,ci:'success'});
  const [handoff]=service.handoffs();assert.equal(service.pending('lead').length,0);
  assert.equal(service.settled({...handoff,event:0}),false);
  assert.equal(service.settled(handoff),true);assert.equal(service.settled(handoff),false);
  const wake=service.pending('lead')[0];
  const unconfirmed=await change(agent('lead'),'move',{id,lane:'blocked',note:'not read'});
  assert.equal(unconfirmed.retained,true);
  assert.equal(unconfirmed.acknowledgeEvidence,handoff.pending);
  service.recordEvidence(pid,id,{...data,ci:'failure'});
  assert.equal(service.pending('lead')[0].id,wake.id);
  service.ack(wake.id,{streamId:'next',messageId:'next'});
  const current=(await service.run(agent('lead'),'get_task',{task:wake.task.ref})).task.extra.board;
  assert.equal(current.evidence.ci,'failure');
  assert.equal(service.handoffs().length,1);
  await change(agent('lead'),'move',{id,lane:'blocked',note:'Seen failure',acknowledgeEvidence:current.pendingEvidence});
  assert.deepEqual(service.handoffs(),[]);
  assert.equal((await read()).cards[0].recoveries,1);
});

test('provider imports are idempotent and evidence acceptance is bound to the exact SHA', async () => {
  const { service, call, change, read } = await setup();
  const item = { url: 'https://forge.example/team/repo/issues/1', title: 'Imported' };
  await assert.rejects(call(agent('dev'), 'ingest', { items: [item] }));
  assert.equal((await call(agent('lead'), 'ingest', { items: [item, item] })).imported, 1);
  assert.equal((await call(agent('lead'), 'ingest', { items: [item] })).imported, 0);
  const id = (await read()).cards[0].id;
  await change(agent('lead'), 'plan', { cards: [{ existing: id, key: 'A' }] });
  const event = service.pending('dev')[0];
  service.ack(event.id, { streamId: 'stream' });
  assert.equal((await read()).cards[0].sessions[0].current, true);
  const e = {
    id,
    url: 'https://forge.example/team/repo/pulls/2',
    sha: 'a'.repeat(40),
    state: 'open',
    ci: 'success',
    review: 'approved',
    comments: 1,
  };
  assert.equal((await call(agent('lead'), 'evidence', e)).accepted, false);
  await change(agent('dev'), 'move', { id, lane: 'review', note: 'tests' });
  await change(agent('lead'), 'move', { id, lane: 'done', note: 'checked' });
  assert.equal((await call(agent('lead'), 'evidence', e)).accepted, true);
  for (const adverse of [{review:'changes'}, {ci:'failure'}, {sha:'b'.repeat(40)}]) {
    assert.equal((await call(agent('lead'), 'evidence', {...e,...adverse})).accepted, false);
    assert.equal((await call(agent('lead'), 'evidence', e)).accepted, false);
    await change(operator,'move',{id,lane:'backlog'});
    await change(operator,'move',{id,lane:'done',note:'reviewed updated evidence'});
    assert.equal((await call(agent('lead'), 'evidence', e)).accepted, true);
  }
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
