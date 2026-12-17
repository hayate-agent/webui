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

test('project knowledge and discussions survive controller change and restart without dispatch',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'project-team-'));
  let storage=await sqliteStorage({directory});
  t.after(async()=>{storage.close();await rm(directory,{recursive:true,force:true});});
  const fixture=await setup(storage);
  let {service,project,change,read}=fixture;
  const invoke=async(p,action,args={},ref=project)=>(await service.run(p,'invoke_provider_action',{project:ref,action,arguments:args})).result;
  const dev=agent('dev'),lead=agent('lead'),second=agent('second');
  const doc={title:'Build',text:'Original'};
  const post=await invoke(dev,'messages.post',{...doc,type:'question',mention:'second'});
  await invoke(second,'messages.reply',{id:post.id,revision:1,text:'Use stable release'});
  await assert.rejects(invoke(dev,'messages.reply',{id:post.id,revision:1,text:'retry'}),/Version/);
  assert.equal((await invoke(dev,'messages.list',{query:'STABLE',mentioned:'second'})).items.length,1);
  await assert.rejects(invoke(second,'messages.resolve',{id:post.id,revision:2}));
  await invoke(dev,'messages.resolve',{id:post.id,revision:2});
  const page=await invoke(dev,'knowledge.create',{...doc,source:post.id});
  await invoke(second,'knowledge.update',{...doc,text:'Replacement',revision:1,id:page.id});
  await assert.rejects(invoke(dev,'knowledge.update',{...doc,revision:1,id:page.id}),/Version/);
  assert.equal((await invoke(dev,'knowledge.read',{id:page.id,revision:1})).text,'Original');
  assert.equal((await invoke(dev,'knowledge.history',{id:page.id})).items.length,2);
  assert.equal((await invoke(dev,'knowledge.list',{query:'original'})).items.length,0);
  const other=(await service.run(operator,'create_project',{title:'Other'})).project.ref;
  await assert.rejects(invoke(operator,'knowledge.read',{id:page.id},other));
  await assert.rejects(invoke(operator,'knowledge.create',{...doc,source:post.id},other));
  assert.equal(service.pending('second').length,0);
  assert.equal((await read()).cards.length,0);
  await change(operator,'configure',{...config,controller:'second',workers:['dev']});
  await assert.rejects(invoke(lead,'knowledge.list'));
  await assert.rejects(invoke(dev,'messages.post',{...doc,type:'decision'}));
  await invoke(second,'messages.post',{...doc,type:'decision'});
  await change(operator,'lifecycle',{operation:'archive'});
  await assert.rejects(invoke(operator,'knowledge.create',doc));
  storage.close();storage=await sqliteStorage({directory});
  service=createWorkItemsService({storage,instanceId:'controller-test'});service.syncAgents(team);
  assert.equal((await invoke(second,'knowledge.read',{id:page.id})).text,'Replacement');
  assert.equal((await invoke(dev,'messages.read',{id:post.id})).items[1].text,'Use stable release');
  await invoke(operator,'board.lifecycle',{version:(await invoke(operator,'board.read')).version,operation:'delete',confirm:'Alpha'});
  await assert.rejects(invoke(dev,'knowledge.read',{id:page.id}));
});

test('get_task supplies bounded project references and honors project access',async()=>{
  const {service,project,change,read}=await setup();
  const dev=agent('dev');
  const invoke=async(action,args)=>(await service.run(operator,'invoke_provider_action',{project,action,arguments:args})).result;
  await change(agent('lead'),'plan',{cards:[{key:'A',title:'A',worker:'dev'},{key:'B',title:'B',after:['A']}]});
  const cards=(await read()).cards;
  for(const card of cards)await invoke('knowledge.create',{taskId:card.id,title:card.key,text:'not copied'});
  await invoke('messages.post',{type:'decision',title:'Policy',text:'Ask team'});
  const task=service.pending('dev')[0].task.ref;
  const ctx=(await service.run(dev,'get_task',{task})).task.extra.projectContext;
  assert.deepEqual(ctx.knowledge.map(k=>k.title),['A']);
  assert.equal(ctx.messages[0].title,'Policy');
  assert.equal(ctx.controller,'lead');assert.equal(ctx.taskId,cards.find(c=>c.key==='A').id);
  await invoke('webui.set_project_acl',{entries:[{principal:'agent:dev',permissions:['read']}]});
  await assert.rejects(service.run(dev,'invoke_provider_action',{project,action:'knowledge.create',arguments:{title:'X',text:'Y'}}));
  await assert.rejects(service.run(agent('second'),'invoke_provider_action',{project,action:'knowledge.list',arguments:{}}));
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

test('P1: implementation slots are durable across projects and never share a workspace',async()=>{
  const storage=memoryStorage();
  const {service,change,read}=await setup(storage);
  const limits={agent:'dev',implementation:2,review:1};
  await assert.rejects(change(agent('lead'),'capacity',limits));
  await change(operator,'capacity',limits);
  await change(operator,'configure',{...config,limit:3});
  const card=(key,workspace)=>({key,title:key,workspace,worker:'dev'});
  await change(agent('lead'),'plan',{cards:[card('A','alpha'),card('B','alpha'),card('C','beta')]});
  assert.deepEqual(service.pending('dev').map(e=>e.task.title),['A','C']);
  const first=await read();
  assert.equal(first.scheduling.free,1);
  assert.equal(first.cards[1].waitingReason,'workspace-busy');
  const other=(await service.run(operator,'create_project',{title:'Second'})).project.ref;
  const invoke=async(action,args)=> (await service.run(operator,'invoke_provider_action',{
    project:other,action:'board.'+action,arguments:args})).result;
  const {version}=await invoke('configure',{version:0,...config});
  await invoke('plan',{version,cards:[card('D','gamma')]});
  assert.equal((await invoke('read',{})).cards[0].waitingReason,'worker-limit');
  const restored=createWorkItemsService({storage,instanceId:'controller-test'});
  restored.syncAgents(team);
  assert.equal(restored.pending('dev').length,2);
  await change(agent('dev'),'move',{id:first.cards[2].id,lane:'blocked',note:'Needs fixture'});
  assert.deepEqual(restored.pending('dev').map(e=>e.task.title),['A','D']);
  assert.equal((await read()).cards[1].lane,'ready');
});

test('P1: legacy workers need isolation before concurrent starts; the project cap still applies',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'capacity',{agent:'dev',implementation:3,review:1});
  await change(operator,'plan',{cards:[{key:'A',title:'old',worker:'dev'},
    {key:'B',title:'new',workspace:'new',worker:'dev'}]});
  assert.equal((await read()).cards[1].waitingReason,'project-limit');
  await change(operator,'configure',{...config,limit:2});
  assert.equal((await read()).cards[1].waitingReason,'isolation-required');
  assert.equal(service.pending('dev').length,1);
});

test('P1: interface evidence unlocks preparation, not acceptance; hard edges survive replanning',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'configure',{...config,limit:2});
  await change(agent('lead'),'plan',{cards:[{key:'A',title:'API',worker:'dev'},
    {key:'B',title:'client',dependencies:[{key:'A',type:'interface'}]},
    {key:'C',title:'deploy',after:['A']}]});
  const [a,b,c]=(await read()).cards;
  assert.equal(b.waitingReason,'dependency');
  await assert.rejects(change(agent('lead'),'plan',{cards:[{existing:c.id,key:'C',dependencies:[{key:'A',type:'approval'}]}]}),/operator/);
  await assert.rejects(change(agent('dev'),'contract',{id:a.id,note:'v1'}));
  await change(agent('lead'),'contract',{id:a.id,note:'verified schema v1'});
  assert.equal(service.pending('second')[0].task.title,'client');
  await change(agent('second'),'move',{id:b.id,lane:'review',note:'tests'});
  await assert.rejects(change(agent('lead'),'move',{id:b.id,lane:'done',note:'checked'}),/Prerequisites/);
  assert.equal((await read()).cards[2].lane,'ready');
  await change(operator,'move',{id:a.id,lane:'done'});
  assert.equal((await read()).cards[2].lane,'in_progress');
  await change(operator,'move',{id:a.id,lane:'ready'});
  assert.deepEqual((await read()).cards[1].waits.start,['A']);
});

test('P1: prepared work releases its slot; integration and approval gates open at different stages',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'configure',{...config,limit:2});
  const edge=(key,type)=>({key,title:key,dependencies:[{key:'A',type}]});
  await change(agent('lead'),'plan',{cards:[{key:'A',title:'source'},edge('B','integration'),edge('C','approval')]});
  const [a,b,c]=(await read()).cards;
  await change(agent('second'),'move',{id:b.id,lane:'review',note:'prepared'});
  assert.equal(service.pending('lead').length,0);
  assert.equal((await read()).cards[1].waitingReason,'integration');
  assert.equal(service.pending('second')[0].task.title,'C');
  await change(agent('second'),'move',{id:c.id,lane:'review',note:'checked'});
  assert.equal(service.pending('lead').length,1);
  await assert.rejects(change(agent('lead'),'move',{id:c.id,lane:'done',note:'verified'}),/Prerequisites/);
  await change(operator,'configure',{...config,paused:true});
  await change(operator,'move',{id:a.id,lane:'done'});
  assert.equal(service.pending('lead').length,0);
  await change(operator,'configure',config);
  service.syncAgents(team);
  assert.deepEqual(service.pending('lead').map(e=>e.task.title).sort(),['B','C']);
  await change(agent('lead'),'move',{id:c.id,lane:'done',note:'verified'});
  assert.equal((await read()).cards[2].lane,'done');
});

test('queued review binds exact heads and consumes a freed slot once, even with lead offline',async()=>{
  const {service,change,call,read}=await setup();
  const lead=agent('lead'), reviewer=agent('second');
  await change(operator,'capacity',{agent:'second',technicalReviewer:true,account:'bot-two',implementation:1,review:1});
  await change(operator,'plan',{cards:['A','B','C'].map(key=>({key,title:key,worker:'dev'}))});
  const cards=(await read()).cards, sha='a'.repeat(40);
  const evidence=(card,head=sha)=>call(lead,'evidence',{id:card.id,url:'https://forge.example/dev/repo/pulls/'+card.key,sha:head,state:'open',ci:'success',review:'missing',comments:0});
  for(const card of cards){
    await change(agent('dev'),'move',{id:card.id,lane:'review',note:'implementation ready'});
    await evidence(card);
    const result=await change(lead,'request_review',{id:card.id,note:'verify'});
    assert.equal(result.queued,card.key!=='A');
  }
  assert.equal((await read()).cards[1].reviewDisposition.candidates.find(c=>c.agent==='second').reason,'capacity');
  await evidence(cards[2],'b'.repeat(40));
  assert.equal((await read()).cards[2].reviewQueue,undefined);
  service.syncAgents(team.slice(1));
  await change(reviewer,'review_result',{id:cards[0].id,sha,note:'feedback',verdict:'changes'});
  service.syncAgents(team.slice(1));service.syncAgents(team.slice(1));
  assert.deepEqual(service.pending('second').map(e=>e.task.title),['B']);
  assert.equal((await read()).cards[1].peer.account,'bot-two');
  assert.deepEqual(service.pending('second')[0].requirement,{capability:'forgejo.review',account:'bot-two',repository:'https://forge.example/dev/repo'});
});

test('diamond roots deduplicate, offline controller does not idle an approved plan; ACL revocation still stops it',async()=>{
  const {service,change,read,project}=await setup();
  await change(operator,'plan',{cards:[{key:'A',title:'root',worker:'dev'},
    ...['B','C'].map(key=>({key,title:key,after:['A'],worker:'dev'})),{key:'D',title:'D',after:['B','C']}]});
  const snapshot=await read();
  assert.deepEqual(snapshot.scheduling.bottlenecks,[{key:'A',affectedTasks:3,unlocksNext:['B','C']}]);
  service.syncAgents(team.slice(1));
  await change(operator,'move',{id:snapshot.cards[0].id,lane:'done',note:'verified'});
  const b=(await read()).cards.find(t=>t.lane==='in_progress');assert.ok(b);
  await service.run(operator,'invoke_provider_action',{project,action:'webui.set_project_acl',arguments:{entries:[{principal:'agent:dev',permissions:['read','write']}]}});
  await change(operator,'move',{id:b.id,lane:'done',note:'verified'});
  assert.equal((await read()).cards.filter(t=>t.lane==='in_progress').length,0);
});

test('P1: peer review slots are independent and freed on verdict',async()=>{
  const {change,call,read,service}=await setup();
  await change(operator,'plan',{cards:['A','B'].map(key=>({key,title:key,worker:'dev'}))});
  const [a,b]=(await read()).cards;
  const sha='a'.repeat(40);
  for(const card of [a,b]) {
    await change(agent('dev'),'move',{id:card.id,lane:'review',note:'tests'});
    await call(agent('lead'),'evidence',{id:card.id,sha,url:'https://forge.example/dev/repo/pulls/'+card.key,
      state:'open',ci:'success',review:'missing',comments:0});
  }
  const request=id=>change(agent('lead'),'request_review',{id,reviewer:'second',note:'check'});
  await request(a.id);
  await assert.rejects(request(b.id),/capacity/);
  assert.equal((await read()).scheduling.workers[1].reviewing,1);
  await change(agent('second'),'review_result',{id:a.id,sha,note:'verified',verdict:'approved'});
  await request(b.id);
  assert.equal(service.pending('second').length,1);
});

test('P1: last approval gate wakes controller once without reassigning the worker',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'configure',{...config,limit:2});
  await change(operator,'plan',{cards:[{key:'A',title:'source',worker:'dev'},
    {key:'B',title:'client',worker:'second',dependencies:[{key:'A',type:'approval'}]}]});
  const [a,b]=(await read()).cards;
  await change(agent('second'),'move',{id:b.id,lane:'review',note:'tests'});
  service.ack(service.pending('lead')[0].id);
  await change(operator,'move',{id:a.id,lane:'done'});
  service.supervise(); service.supervise();
  assert.equal(service.pending('second').length,0);
  assert.equal(service.pending('lead').length,1);
  assert.ok(service.pending('lead')[0].task.description.includes(b.id));
});

test('P1: mixed cycles and conflicting dependency formats roll back atomically',async()=>{
  const {read,change}=await setup();
  const b={key:'B',title:'B',dependencies:[{key:'A',type:'approval'}]};
  await assert.rejects(change(operator,'plan',{cards:[{key:'A',title:'A',after:['B']},b]}),/Cyclic/);
  await assert.rejects(change(operator,'plan',{cards:[{...b,after:[]}]}),/either/);
  assert.equal((await read()).cards.length,0);
});

test('P1: stalled chain reaches controller; scheduled follow-up survives restart, fires once and never restarts work',async()=>{
  let now=Date.now(); const storage=memoryStorage();
  const {service,change,read,note}=await setup(storage,()=>now);
  await change(operator,'plan',{cards:[{key:'A',title:'source'},{key:'B',title:'dependent',after:['A']}]});
  const [a,b]=(await read()).cards;
  await change(operator,'move',{id:a.id,lane:'rejected'});
  now+=1800001; service.supervise();
  const reminder=service.pending('lead')[0].task;
  assert.ok(reminder.description.includes(b.id));
  const follow={id:b.id,owner:'API team',note:'revised contract',minutes:2};
  await assert.rejects(change(agent('dev'),'follow_up',follow));
  await change(agent('lead'),'follow_up',follow);
  await assert.rejects(change(agent('lead'),'follow_up',{...follow,minutes:5}),/postpone/);
  await note('lead',reminder.ref,'Waiting for API team');
  await service.run(agent('lead'),'complete_task',{task:reminder.ref});
  const restored=createWorkItemsService({storage,instanceId:'controller-test',now:()=>now});
  now+=119999; restored.supervise(); assert.equal(restored.pending('lead').length,0);
  now++; restored.supervise(); restored.supervise();
  assert.equal(restored.pending('lead').length,1);
  assert.equal((await read()).cards[1].lastFollowUp.owner,'API team');
  assert.equal(restored.pending('dev').length,0);
});

test('stale assignments recur after backoff, with no duplicate worker or controller starts',async()=>{
  let now=Date.now(); const storage=memoryStorage();
  const {service,change,note,read}=await setup(storage,()=>now);
  await change(operator,'configure',{...config,remindMinutes:1});
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const event=service.pending('dev')[0];
  service.ack(event.id,{streamId:'worker',messageId:'m'});
  now+=60001;
  assert.deepEqual(service.inspections(),[{agent:'dev',event:event.id,stream:'worker'}]);
  const observations=new Map([[event.id,true]]);
  service.supervise(observations);
  const reminder=service.pending('lead')[0];
  assert.match(reminder.task.description,/terminal without transition/);
  await note('lead',reminder.task.ref,'Checked');
  const task=(await read()).cards.find(t=>t.key==='A');
  await assert.rejects(service.run(agent('lead'),'complete_task',{task:reminder.task.ref}),/Unresolved terminal/);
  await change(agent('lead'),'decision',{id:task.id,event:event.id,assignment:task.assignment,outcome:'escalate',category:'permission',question:'Wer darf den Arbeitsbereich prüfen?',note:'Check abandoned checkout'});
  await service.run(agent('lead'),'complete_task',{task:reminder.task.ref});
  const restored=createWorkItemsService({storage,instanceId:'controller-test',now:()=>now});
  now+=120000; restored.supervise(observations);
  assert.equal(restored.pending('lead').length,0);
  now+=60001; restored.supervise(observations); restored.supervise(observations);
  assert.equal(restored.pending('lead').length,0,'no controller churn during an operator decision');
  const alertId=restored.decisions()[0].id;
  await change(operator,'decision',{id:task.id,event:event.id,assignment:task.assignment,outcome:'answer',alertId,note:'Inspect original owner'});
  restored.supervise(observations);
  const [again]=restored.pending('lead');
  assert.notEqual(again.task.ref,reminder.task.ref); assert.notEqual(again.id,reminder.id);
  await assert.rejects(restored.run(agent('lead'),'complete_task',{task:reminder.task.ref}),/already closed/);
  restored.ack(again.id,{streamId:'inspection',messageId:'m2'});
  now+=60001; restored.supervise(new Map([[again.id,true]]));
  assert.equal((await read()).cards.find(t=>t.reminder && t.lane==='in_progress').needsOperator,true);
  assert.equal(restored.pending('dev').length+restored.pending('lead').length,0);
  await change(operator,'configure',{...config,paused:true});
  assert.deepEqual(restored.inspections(),[]);
});

test('host observations survive chat termination without a duplicate worker and expire to unknown',async()=>{
  let now=Date.now();
  const {service,change,read}=await setup(memoryStorage(),()=>now);
  await change(operator,'configure',{...config,remindMinutes:0});
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const event=service.pending('dev')[0];service.ack(event.id,{streamId:'worker',messageId:'m'});
  assert.equal(service.inspections()[0].event,event.id);
  service.supervise(new Map([[event.id,true]]));
  const current=async()=>(await read()).cards[0];
  const card=await current();
  const states=new Map([[event.id,{state:'running'}]]);
  service.supervise(new Map(),states);
  const version=(await read()).version;
  service.supervise(new Map(),states);
  assert.equal((await read()).version,version);
  assert.equal((await current()).executionState,'running');
  const park=()=>change(operator,'decision',{id:card.id,assignment:card.assignment,event:event.id,outcome:'park',note:'check'});
  await assert.rejects(park(),/dispatcher/);
  now+=180001;assert.equal((await current()).executionState,'unknown');
  await assert.rejects(park(),/dispatcher/);
  service.supervise(new Map(),new Map([[event.id+1,{state:'ended'}]]));
  assert.equal((await current()).executionState,'unknown');
  assert.equal(service.pending('dev').length+service.pending('lead').length,0);
});

for (const mode of ['interrupted','unavailable','unknown','result','recorded','unconfirmed','stopped','legacy'])
test('inspection attempts are fenced, no business replay: '+mode,async()=>{
  let now=Date.now();const storage=memoryStorage();
  const {service,change,note,read}=await setup(storage,()=>now);
  await change(operator,'configure',{...config,remindMinutes:1});
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const worker=service.pending('dev')[0]; const initial=(await read()).cards[0];
  now+=60001;service.supervise();const first=service.pending('lead')[0];
  service.ack(first.id,{streamId:'first',messageId:'m'});
  if(mode==='recorded')await note('lead',first.task.ref,'Result saved');
  const snapshot={settled:true,state:'blocked',counts:{running:0,ready:0,blocked:0,paused:0,cancelled:0,completed:0},reasons:[],
    direct:{state:mode==='unknown'||mode==='recorded'?'interrupted':mode==='unconfirmed'?'unavailable':mode,effects:mode==='unknown'?'unknown':'clear'}};
  if(mode==='legacy')delete snapshot.direct;
  const apply=(svc,event)=>svc.supervise(new Map(),new Map([[event,snapshot]]));
  apply(service,first.id);
  if(mode==='unavailable'){
    assert.equal(service.pending('lead').length,0);snapshot.direct.recovered=true;apply(service,first.id);
  }
  const restored=createWorkItemsService({storage,instanceId:'controller-test',now:()=>now});
  apply(restored,first.id);
  assert.equal(restored.pending('dev')[0].id,worker.id);assert.equal((await read()).cards[0].assignment,initial.assignment);
  if(!['interrupted','unavailable'].includes(mode)){assert.equal(restored.pending('lead').length,0);return;}
  const [next]=restored.pending('lead');assert.ok(next);assert.equal(restored.pending('lead').length,1);
  assert.notEqual(next.task.ref,first.task.ref);
  await assert.rejects(note('lead',first.task.ref,'late'));await assert.rejects(restored.run(agent('lead'),'complete_task',{task:first.task.ref}));
  restored.ack(next.id,{streamId:'second',messageId:'n'});apply(restored,next.id);
  assert.equal(restored.pending('lead').length,0);
  await note('lead',next.task.ref,'Checked');await restored.run(agent('lead'),'complete_task',{task:next.task.ref});
  await assert.rejects(restored.run(agent('lead'),'complete_task',{task:next.task.ref}));
  assert.equal((await read()).cards.filter(c=>c.reminder&&c.lane==='done').length,1);
});

test('unacknowledged inspection escalates once without creating another event',async()=>{
  let now=Date.now();
  const {service,change,read}=await setup(memoryStorage(),()=>now);
  await change(operator,'configure',{...config,remindMinutes:1});
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  now+=60001; service.supervise();
  const original=service.pending('lead')[0].id;
  now+=180001; service.supervise(); service.supervise();
  const reminder=(await read()).cards.find(t=>t.reminder);
  assert.equal(reminder.needsOperator,true);
  assert.equal(reminder.comments.filter(c=>c.text.includes('Keine Zustellbestätigung')).length,1);
  assert.deepEqual(service.pending('lead').map(e=>e.id),[original]);
});

test('immediate terminal decision survives SQLite restart, deadline alone cannot close it, alert has exact receipt',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'terminal-'));
  let storage=await sqliteStorage({directory});
  t.after(async()=>{storage.close();await rm(directory,{recursive:true,force:true});});
  const {service,project,change,read,note}=await setup(storage);
  await change(operator,'plan',{cards:[{key:'A',title:'work'},{key:'B',title:'next'}]});
  const event=service.pending('dev')[0];
  service.ack(event.id,{streamId:'worker',messageId:'m'});
  assert.equal(service.inspections()[0].event,event.id);
  service.supervise(new Map([[event.id,true]]));
  const reminder=service.pending('lead')[0];
  const a=(await read()).cards.find(c=>c.key==='A');
  await change(agent('lead'),'follow_up',{id:a.id,owner:'dev',minutes:100,note:'wait'});
  await note('lead',reminder.task.ref,'deadline');
  await assert.rejects(service.run(agent('lead'),'complete_task',{task:reminder.task.ref}),/Unresolved terminal/);
  storage.close();storage=await sqliteStorage({directory});
  const restored=createWorkItemsService({storage,instanceId:'controller-test'});
  restored.supervise(new Map([[event.id,true]]));
  assert.deepEqual(restored.pending('lead').map(e=>e.id),[reminder.id]);
  const invoke=async(principal,action,args={})=>(await restored.run(principal,'invoke_provider_action',{project,action:'board.'+action,arguments:args})).result;
  const decide=async(p,outcome,eventId=event.id)=>invoke(p,'decision',{version:(await invoke(operator,'read')).version,id:a.id,assignment:a.assignment,event:eventId,outcome,category:'permission',question:'Wer darf den Zugriff freigeben?',note:'External permission missing; checkout checked'});
  await assert.rejects(decide(operator,'park',event.id+1));
  await assert.rejects(decide(agent('lead'),'park'));
  await decide(agent('lead'),'escalate');
  const [alert]=restored.alerts();
  await invoke(agent('lead'),'evidence',{id:a.id,url:'https://forge.example/dev/repo/pulls/4',sha:'1'.repeat(40),state:'open',ci:'success',review:'missing',comments:0});
  await decide(agent('lead'),'escalate');
  assert.deepEqual(restored.alerts(),[alert]);
  assert.equal(restored.alertDisplayed(a.id,'wrong'),false);
  assert.equal(restored.alertDisplayed(a.id,alert.id),true);
  assert.ok((await invoke(operator,'read')).cards.find(t=>t.id===a.id).alert.displayedAt);
  await restored.run(agent('lead'),'complete_task',{task:reminder.task.ref});
  await decide(operator,'park');
  assert.equal(restored.pending('dev')[0].task.title,'next');
  assert.equal(restored.alerts().length,0);
  await assert.rejects(decide(operator,'park'));
});

test('active child attestation keeps the checkout and does not replay; correction outranks older work',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'plan',{cards:[{key:'A',title:'fix',worker:'dev'}]});
  const a=(await read()).cards[0];
  await change(agent('dev'),'move',{id:a.id,lane:'review',note:'delivery'});
  await change(operator,'plan',{cards:[{key:'B',title:'other',worker:'dev'},{key:'C',title:'prep',worker:'dev',preparation:true}]});
  await change(agent('lead'),'move',{id:a.id,lane:'ready',note:'correction'});
  const b=(await read()).cards.find(t=>t.key==='B');
  const event=service.pending('dev')[0];
  service.ack(event.id,{streamId:'worker',messageId:'m'});
  service.supervise(new Map([[event.id,true]]));
  const decision={id:b.id,assignment:b.assignment,event:event.id,note:'child running'};
  await change(agent('dev'),'decision',{...decision,outcome:'active_child'});
  await assert.rejects(change(operator,'decision',{...decision,outcome:'park'}));
  assert.equal(service.pending('dev').length,0);
  await change(agent('dev'),'move',{id:b.id,lane:'blocked',note:'child stopped; needs owner'});
  assert.equal(service.pending('dev')[0].task.title,'fix');
});

test('internal holds stay on the card; only explicit questions enter the operator inbox',async()=>{
  const {service,change,read}=await setup();
  await change(operator,'plan',{cards:[{key:'A',title:'work'}]});
  const event=service.pending('dev')[0];
  service.ack(event.id,{streamId:'worker',messageId:'m'});
  service.supervise(new Map([[event.id,true]]));
  const a=(await read()).cards.find(t=>t.key==='A');
  const args={id:a.id,assignment:a.assignment,event:event.id,note:'internal details'};
  await assert.rejects(change(agent('lead'),'decision',{...args,outcome:'escalate'}),/category/);
  await change(agent('lead'),'follow_up',{id:a.id,owner:'lead',minutes:5,note:'check existing child'});
  await change(agent('lead'),'decision',{...args,outcome:'investigate'});
  assert.deepEqual(service.decisions(),[]);
  const question={...args,outcome:'escalate',category:'permission',question:'Wer erteilt den Zugriff?'};
  await change(agent('lead'),'decision',question);
  await change(agent('lead'),'decision',question);
  const [d]=service.decisions();
  await change(agent('dev'),'decision',{...args,outcome:'active_child',note:'child still writing'});
  assert.deepEqual(service.decisions(),[d]);
  await assert.rejects(change(operator,'decision',{...args,outcome:'park'}));
  const inbox=(await service.run(operator,'list_tasks',{})).tasks.filter(t=>t.extra.decision);
  assert.equal(inbox.length,1);
  assert.equal(inbox[0].description,question.question);
  assert.equal(inbox[0].assignees.length,1);
  await assert.rejects(service.run(agent('lead'),'get_task',{task:inbox[0].ref}));
  const answer={...args,outcome:'answer',alertId:d.id,note:'owner'};
  await assert.rejects(change(agent('lead'),'decision',answer));
  await assert.rejects(change(operator,'decision',{...answer,alertId:'old'}));
  await change(operator,'decision',answer);
  await assert.rejects(change(operator,'decision',{...args,outcome:'park'}));
  assert.deepEqual(service.decisions(),[]);
  assert.equal(service.pending('dev').length,0);
});

test('late terminal response from the previous stream does not apply to a new assignment',async()=>{
  let now=Date.now();
  const {service,change,read}=await setup(memoryStorage(),()=>now);
  await change(operator,'configure',{...config,remindMinutes:1});
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const id=(await read()).cards[0].id;
  const old=service.pending('dev')[0];
  service.ack(old.id,{streamId:'previous',messageId:'old'});
  now+=60001;
  const [probe]=service.inspections();
  await change(agent('dev'),'move',{id,lane:'review',note:'submitted'});
  await change(agent('lead'),'move',{id,lane:'ready',note:'fix'});
  const fresh=service.pending('dev')[0];
  service.ack(fresh.id,{streamId:'new',messageId:'next'});
  now+=60001;
  service.supervise(new Map([[probe.event,true]]));
  assert.match(service.pending('lead')[0].task.description,/activity unconfirmed/);
  assert.equal((await read()).cards[0].sessions.find(s=>s.current).event,fresh.id);
});

test('current undelivered assignment survives pause during ack, SQLite event retention and restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'outbox-'));
  let storage=await sqliteStorage({directory});
  t.after(async()=>{storage.close();await rm(directory,{recursive:true,force:true});});
  const {service,change}=await setup(storage);
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const event=service.pending('dev')[0];
  await change(operator,'configure',{...config,paused:true});
  service.ack(event.id,{streamId:'s',messageId:'m'});
  storage.prune({now:Date.now()+10000,eventMs:1,completedTaskMs:1000});
  assert.equal(service.pending('dev').length,0);
  await change(operator,'configure',config);
  storage.close(); storage=await sqliteStorage({directory});
  const restored=createWorkItemsService({storage,instanceId:'controller-test'});
  assert.deepEqual(restored.pending('dev').map(e=>[e.id,e.task.ref]),[[event.id,event.task.ref]]);
  restored.ack(event.id,{streamId:'s',messageId:'m'});
  assert.equal(restored.pending('dev').length,0);
});

test('technical profile, structured conflict and exact receipt set fence acceptance',async()=>{
  const {change,call,read}=await setup();
  const lead=agent('lead'), reviewer=agent('second');
  const profile={agent:'second',implementation:1,review:1,account:'bot-two'};
  await change(operator,'capacity',{...profile,technicalReviewer:false});
  await change(operator,'plan',{cards:[{key:'A',title:'Work',worker:'dev'}]});
  const id=(await read()).cards[0].id;
  await change(agent('dev'),'move',{id,lane:'blocked',note:'check delivery'});
  await change(lead,'move',{id,lane:'review',note:'evidence now supplied'});
  const heads=[1,2].map(n=>({url:'https://forge.example/dev/repo/pulls/'+n,sha:String(n).repeat(40)}));
  const evidence={id,...heads[0],state:'open',ci:'success',review:'approved',comments:0};
  await call(lead,'evidence',evidence);
  await change(operator,'delivery',{id,heads});
  const req={id,reviewer:'second',note:'both heads'};
  await assert.rejects(change(lead,'request_review',req),/technical/);
  await change(operator,'capacity',{...profile,technicalReviewer:true});
  await change(lead,'request_review',req);
  const receipts=heads.map((h,i)=>({...h,login:'bot-two',reviewId:i+1}));
  const result={id,sha:evidence.sha,note:'both',verdict:'approved',receipts};
  await assert.rejects(change(reviewer,'review_result',{...result,receipts:receipts.slice(0,1)}),/receipts/);
  await assert.rejects(change(reviewer,'review_result',{...result,receipts:receipts.map(r=>({...r,login:'personal'}))}),/receipts/);
  await change(reviewer,'review_result',result);
  const accept=()=>change(lead,'move',{id,lane:'done',note:'verified'});
  await assert.rejects(accept(),/verification/);
  await change(operator,'verify_review',{id,receipts,note:'checked both official reviews and CI'});
  await change(lead,'move',{id,lane:'ready',note:'fix validation'});
  assert.equal((await read()).cards[0].peer.verifiedBy,undefined);
  await change(agent('dev'),'move',{id,lane:'review',note:'corrected'});
  await assert.rejects(accept(),/verification/);
  const corrected={...evidence};
  await call(lead,'evidence',corrected);
  receipts[0].sha=corrected.sha;
  await change(lead,'request_review',req);
  await change(reviewer,'review_result',{...result,sha:corrected.sha,receipts});
  await assert.rejects(accept(),/verification/);
  await change(operator,'verify_review',{id,receipts,note:'verified corrected head'});
  await change(operator,'capacity',{...profile,technicalReviewer:false});
  await assert.rejects(accept(),/verification/);
  await change(operator,'capacity',{...profile,technicalReviewer:true});
  await call(lead,'evidence',{...evidence,comments:1});
  await accept();
  assert.equal((await call(lead,'evidence',{...evidence,comments:1})).accepted,true);
  await call(lead,'evidence',{...evidence,ci:'failure'});
  assert.equal((await read()).cards[0].peer.verifiedBy,null);
});

test('orphaned inspection claims only its own work, alerts survive restart and comments do not defer checks',async()=>{
  let now=Date.now(); const storage=memoryStorage();
  const {change,service,read,note}=await setup(storage,()=>now);
  await change(operator,'configure',{...config,limit:2,remindMinutes:1});
  await change(operator,'plan',{cards:[{key:'A',title:'one',worker:'dev'}]});
  now+=60001;service.supervise();
  const first=service.pending('lead')[0];
  service.ack(first.id,{streamId:'inspection',messageId:'m'});
  await change(operator,'plan',{cards:[{key:'B',title:'two',worker:'second'}]});
  const second=service.pending('second')[0];
  now+=59000;await note('second',second.task.ref,'Still here');
  now+=1001;service.supervise(new Map([[first.id,true]]));
  const restored=createWorkItemsService({storage,instanceId:'controller-test',now:()=>now});
  restored.supervise();
  assert.equal(restored.alerts().length,1);
  const [a,b]=(await read()).cards.filter(t=>!t.reminder);
  const pending=restored.pending('lead');
  assert.equal(pending.length,1);
  assert.ok(pending[0].task.description.includes(b.id));
  assert.ok(!pending[0].task.description.includes(a.id));
  assert.equal(restored.pending('dev').length,1);
  await change(agent('dev'),'move',{id:a.id,lane:'blocked',note:'missing evidence'});
  now+=60001;restored.supervise();
  assert.ok(restored.pending('lead').some(e=>e.task.description?.includes(a.id+' (blocked')));
});

test('independent review is assigned, head-bound and returns a correction to the original worker',async()=>{
  const {service,change,call,read}=await setup();
  await change(operator,'plan',{cards:[{key:'A',title:'Work'}]});
  const id=(await read()).cards[0].id;
  const lead=agent('lead'), reviewer=agent('second'), dev=agent('dev');
  await change(dev,'move',{id,lane:'review',note:'implementation'});
  const evidence={id,sha:'a'.repeat(40),url:'https://forge.example/dev/repo/pulls/3',state:'open',ci:'success',review:'missing',comments:0};
  await call(lead,'evidence',evidence);
  const request={id,reviewer:'second',note:'Check isolation'};
  await assert.rejects(change(lead,'request_review',{...request,reviewer:'dev'}));
  await change(lead,'request_review',request);
  assert.equal(service.pending('lead').length,0);
  assert.equal(service.pending('second')[0].task.extra.board.role,'reviewer');
  await assert.rejects(change(operator,'configure',{...config,workers:['dev']}),/Worker still owns/);
  await assert.rejects(change(lead,'move',{id,lane:'done',note:'bypass'}));
  const result={id,sha:evidence.sha,verdict:'approved',note:'checked'};
  await assert.rejects(change(dev,'review_result',result));
  await call(lead,'evidence',{...evidence,sha:'b'.repeat(40)});
  await assert.rejects(change(reviewer,'review_result',result),/Head changed/);
  await change(reviewer,'review_result',{...result,verdict:'blocked',reason:'role_conflict'});
  assert.equal((await read()).cards[0].peer.reason,'role_conflict');
  assert.equal(service.pending('lead').length,1);
  await assert.rejects(change(lead,'move',{id,lane:'done',note:'bypass'}));
  await change(lead,'request_review',request);
  await change(reviewer,'review_result',{...result,sha:'b'.repeat(40),verdict:'changes'});
  await change(lead,'move',{id,lane:'ready',note:'Fix isolation'});
  assert.equal(service.pending('dev')[0].task.extra.board.lastReturn,'Fix isolation');
  await change(dev,'move',{id,lane:'review',note:'fixed'});
  await call(lead,'evidence',{...evidence,sha:'c'.repeat(40)});
  await change(lead,'request_review',request);
  await change(reviewer,'review_result',{...result,sha:'c'.repeat(40)});
  await assert.rejects(change(lead,'move',{id,lane:'done'}),/review evidence/);
  await change(lead,'move',{id,lane:'done',note:'controller verified'});
  assert.equal((await read()).cards[0].acceptedSha,'c'.repeat(40));
});

test('backend coalesces stale cards within cooldown, including after restart',async()=>{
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
  assert.equal(restored.pending('lead').length,1);assert.equal((await read()).cards.filter(c=>c.lane!=='done').length,3);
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
