import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRunsService, RUN_FEATURES } from '../hermes-adapter/runs-service.mjs';
import { WEBUI_GUIDE } from '../hermes-adapter/openui.mjs';
const native = JSON.parse(await readFile(new URL('./fixtures/hermes-kalliope-native-run.json', import.meta.url)));
const flags = { runs_idempotency: { durable: true }, ...Object.fromEntries(['run_submission','run_status','run_events_sse','run_stop','run_steer','run_approval_response','session_resources'].map(k => [k,true])) };
class API {
 rows = new Map(); calls=[]; state='running'; fail=false; messages=[];
 async json(method,route,body) {
  this.calls.push({method,route,body});
  if(route==='/v1/capabilities')return {features:flags};
  if(route==='/api/sessions'){this.rows.set(body.id,{id:body.id,title:body.title});return {session:this.rows.get(body.id)};}
  if(route.endsWith('/messages?order=latest&limit=40&offset=0'))return {data:this.messages};
  if(route.startsWith('/api/sessions/')) {
   const row=this.rows.get(route.split('/')[3]);
   if(method==='PATCH'&&row) Object.assign(row,body);
   return {session:row};
  }
  if(route==='/v1/runs'){if(this.fail)throw Error('lost ACK');this.session=body.session_id;return {run_id:native.run_id,status:'queued'};}
  if(route.endsWith('/steer'))return {run_id:native.run_id,accepted:true};
  if(route.endsWith('/stop'))return {run_id:native.run_id,status:'stopping'};
  if(route.endsWith('/approval'))return {run_id:native.run_id,resolved:1};
  return {run_id:native.run_id,session_id:this.session,status:this.state,approval:this.approval,...this.outcome};
 }
 async events(run, ingest) { for(const event of this.eventsFixture ?? native.events)await ingest(event); }
 async stop(){}
}
async function setup(t){const directory=await mkdtemp(path.join(os.tmpdir(),'native-runs-'));const api=new API();const config={api,directory,nativeUrl:'http://127.0.0.1:8642/p/test'};let service=await createRunsService(config);t.after(async()=>{await service.stop();await rm(directory,{recursive:true,force:true});});return {api,config,get service(){return service},async restart(){await service.stop();service=await createRunsService(config);}};}
test('voice speaks only an unambiguous exact completed run output with a visible row', async t => {
 const s = await setup(t), call = (cap, input) => s.service.dispatch(cap, input, randomUUID());
 const { id } = await call('streams', { action: 'create', idempotencyKey: randomUUID() });
 const finalText = 'Das ist die richtige Antwort.';
 s.api.messages = [{ id: 1, role: 'assistant', content: 'Alte Antwort' }];
 s.api.eventsFixture = [{ seq: 0, run_id: native.run_id, event: 'run.completed', output: finalText, completed: true, partial: false, interrupted: false }];
 const input = { action: 'send', streamId: id, id: randomUUID(), text: 'Welche Antwort?', responseStyle: 'voice-brief' };
 assert.equal((await call('messages', { action: 'read', streamId: id })).voiceAvailable, true);
 await assert.rejects(call('messages', { ...input, text: '/reload' }));
 assert.equal((await call('messages', input)).admissionId, native.run_id);
 await assert.rejects(call('messages', { ...input, id: randomUUID() }));
 await assert.rejects(call('messages', { ...input, responseStyle: undefined }));
 const run = s.api.calls.find(c => c.route === '/v1/runs');
 assert.equal(run.body.input, input.text);
 assert.match(run.body.instructions, /35 words/);
 const status = (patch = {}) => call('messages', { action: 'submission-status', streamId: id, id: input.id, runId: native.run_id, voice: true, ...patch });
 assert.deepEqual(await status(), { status: 'pending' });
 s.api.state = 'completed';
 const user = { id: 2, role: 'user', content: input.text };
 const assistant = { id: 3, role: 'assistant', content: finalText };
 s.api.outcome = { user_row_id: 2 };
 s.api.messages.push(user, assistant);
 assert.deepEqual(await status(), { status: 'completed', messageId: '3', text: finalText });
 assert.deepEqual(await status({ id: randomUUID() }), { status: 'unavailable' });
 assert.deepEqual(await status({ runId: `run_${'f'.repeat(32)}` }), { status: 'unavailable' });
 s.api.messages.push({ id: 4, role: 'user', content: 'Competing turn' });
 assert.deepEqual(await status(), { status: 'unavailable' });
 s.api.messages.pop();
 s.api.messages.push({ ...assistant, id: 5 });
 assert.deepEqual(await status(), { status: 'unavailable' });
 assert.equal(s.api.calls.filter(c => c.route === '/v1/runs').length, 1);
});
test('native-runs reactions persist, remove, wake once, and fence uncertain admission', async t => {
 const s=await setup(t);const call=(cap,input,key=randomUUID())=>s.service.dispatch(cap,input,key);
 const {id}=await call('streams',{action:'create',idempotencyKey:randomUUID()});
 s.api.messages=[{id:1,role:'assistant',content:'The exact native answer'}];
 const react=(emoji,extra={},key=randomUUID())=>call('messages',{action:'react',streamId:id,messageId:'1',emoji,...extra},key);
 assert.ok(RUN_FEATURES.includes('reactions-v1'));
 assert.equal((await react('👍')).woke,false);
 assert.equal((await react('👍')).changed,false);
 await s.restart();
 assert.equal((await call('messages',{action:'read',streamId:id})).messages[0].reactions[0].emoji,'👍');
 assert.equal((await call('messages',{action:'sessions',operation:'preview',sessionId:id})).messages[0].reactions[0].emoji,'👍');
 await react('👍',{remove:true});
 assert.equal((await react('👍',{remove:true})).changed,false);
 for(const extra of [{messageId:'999'},{messageId:'__proto__'},{messageId:'../1'},{streamId:'private'}])await assert.rejects(react('👍',extra));
 for(const emoji of ['text','', '<🔥>','🔥\n'])await assert.rejects(react(emoji));
 const key=randomUUID();assert.equal((await react('🤔',{},key)).woke,true);
 await react('🤔',{},key);await react('🤔');
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,1);
 assert.match(s.api.calls.find(c=>c.route==='/v1/runs').body.input,/Reaction 🤔 on your message: "The exact native answer"/);
 assert.equal(s.api.calls.find(c=>c.route==='/v1/runs').body.instructions,WEBUI_GUIDE,'dashboard guide is the run instructions');
 await assert.rejects(react('😢'), 'busy reaction cannot start another run');
 assert.equal((await react('❤️')).woke,false,'ack allowed without touching current run');
 s.api.state='completed';s.api.fail=true;
 assert.equal((await react('😢')).deliveryUnknown,true);
 s.api.fail=false;await s.restart();
 assert.equal((await react('😢')).changed,false);
 await react('😢',{remove:true});
 await assert.rejects(react('😢'),'removal/new ID cannot bypass uncertain wake fence');
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,2,'no uncertain retry');
 assert.equal(s.api.calls.some(c=>c.route.endsWith('/steer')||c.route.endsWith('/stop')),false);
});
test('native session rename persists the native title without submitting or interrupting work', async t => {
 const s=await setup(t);const call=(cap,input,key=randomUUID())=>s.service.dispatch(cap,input,key);
 const {id}=await call('streams',{action:'create',idempotencyKey:randomUUID(),title:'Old'});
 assert.ok(RUN_FEATURES.includes('rename-streams'));
 assert.equal((await call('messages',{action:'sessions',operation:'list'})).sessions[0].canRename,true);
 const key=randomUUID(), input={action:'rename',streamId:id,title:'  Native new name  '};
 assert.equal((await call('streams',input,key)).renamed,true);
 await call('streams',input,key);
 assert.equal(s.api.calls.filter(c=>c.method==='PATCH').length,1,'same operation is not replayed');
 await assert.rejects(call('streams',{...input,title:'Different'},key));
 assert.equal(s.api.rows.get(id).title,'Native new name');
 assert.equal((await call('streams',{action:'list'})).streams[0].title,'Native new name');
 assert.equal((await call('messages',{action:'read',streamId:id})).title,'Native new name');
 await s.restart();
 assert.equal((await call('streams',{action:'list'})).streams[0].title,'Native new name');
 await call('messages',{action:'sessions',operation:'rename',sessionId:id,name:'Picker renamed'});
 assert.equal(s.api.rows.get(id).title,'Picker renamed');
 assert.equal((await call('messages',{action:'sessions',operation:'list'})).sessions[0].name,'Picker renamed');
 for(const title of ['', ' ', 'x'.repeat(301), 'line\nfeed', null, 123]) await assert.rejects(call('streams',{action:'rename',streamId:id,title}));
 await assert.rejects(call('streams',{action:'rename',streamId:'private',title:'Forbidden'}));
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs'||c.route.endsWith('/stop')||c.route.endsWith('/steer')).length,0);
});
test('native rename keeps explicitly shared imported sessions read-only', async t => {
 const s=await setup(t);await s.service.stop();
 s.api.rows.set('shared',{id:'shared',title:'Native history'});
 const shared=await createRunsService({...s.config,sharedSessions:['shared']});t.after(()=>shared.stop());
 const call=(cap,input)=>shared.dispatch(cap,input,randomUUID());
 assert.equal((await call('messages',{action:'sessions',operation:'list'})).sessions[0].canRename,false);
 await call('messages',{action:'sessions',operation:'set',sessionId:'shared',status:'active'});
 assert.equal((await call('streams',{action:'list'})).streams[0].canRename,false);
 await assert.rejects(call('streams',{action:'rename',streamId:'shared',title:'Not owned'}));
 await assert.rejects(call('messages',{action:'sessions',operation:'rename',sessionId:'shared',name:'Not owned'}));
 assert.equal(s.api.calls.filter(c=>c.method==='PATCH').length,0);
 await assert.rejects(call('messages',{action:'react',streamId:'shared',messageId:'1',emoji:'👍'}));
});
test('native session history and picker preview expose WebUI millisecond timestamps', async t => {
 const s=await setup(t);const call=(cap,input)=>s.service.dispatch(cap,input,randomUUID());
 const {id}=await call('streams',{action:'create',idempotencyKey:randomUUID(),title:'Native time'});
 const at=Date.parse('2026-12-03T10:11:12.125Z');
 s.api.messages=[{id:1,role:'assistant',content:'Timestamp regression',timestamp:at/1000}];
 const history=await call('messages',{action:'read',streamId:id});
 const preview=await call('messages',{action:'sessions',operation:'preview',sessionId:id});
 assert.equal(history.messages[0].timestamp,at);
 assert.equal(preview.messages[0].timestamp,at);
});
test('native runs created sessions, durable receipt, actual event board and exact run controls',async t=>{
 const s=await setup(t);const call=(cap,input)=>s.service.dispatch(cap,input,randomUUID());
 assert.ok(!RUN_FEATURES.includes('turn-control-v1'));assert.ok(RUN_FEATURES.includes('run-control-v1'));
 const created=await call('streams',{action:'create',idempotencyKey:randomUUID(),title:'test'});const id=created.id;
 const input={action:'send',streamId:id,id:randomUUID(),text:'test'};
 await assert.rejects(call('messages',{...input,mode:'idle'}));
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,0);
 await call('messages',input);await call('messages',input);assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,1);
 await assert.rejects(call('messages',{...input,id:randomUUID()}));
 await assert.rejects(call('messages',{...input,id:randomUUID(),mode:'followUp'}));
 await assert.rejects(call('messages',{...input,id:randomUUID(),mode:'idle'}));
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,1);
 await assert.rejects(call('messages',{...input,id:randomUUID(),mode:'steer',controlRef:'stale'}));
 await call('messages',{...input,id:randomUUID(),mode:'steer',controlRef:native.run_id});
 await assert.rejects(call('messages',{action:'stop',streamId:id,controlRef:'stale'}));
 await call('messages',{action:'stop',streamId:id,controlRef:native.run_id});
 s.api.approval={request_id:'exact-approval',choices:['once','deny'],command:'controlled fixture'};
 const waiting=await call('messages',{action:'read',streamId:id});assert.equal(waiting.dialogs[0].generation,native.run_id);
 await assert.rejects(call('messages',{action:'dialog-answer',streamId:id,id:'exact-approval',generation:'stale',answer:{value:'once'}}));
 await call('messages',{action:'dialog-answer',streamId:id,id:'exact-approval',generation:native.run_id,answer:{value:'once'}});
 assert.deepEqual(s.api.calls.find(c=>c.route.endsWith('/approval')).body,{request_id:'exact-approval',choice:'once'});
 s.api.state='unknown';await assert.rejects(call('messages',{...input,id:randomUUID()}));
 assert.equal((await call('messages',{action:'read',streamId:id})).readOnly,true);
 s.api.state='completed';
 const board=await call('messages',{action:'work',streamId:id});assert.equal(board.records.filter(r=>r.source==='subagent').length,2);
 assert.equal(board.records[0].tasks[1].state,'running');
 await s.restart();await call('messages',input);assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,1,'no replay after restart');
});
test('native run outcomes settle the correlated user row and survive connector restart', async t => {
 const s = await setup(t), call = (cap, input) => s.service.dispatch(cap, input, randomUUID());
 const { id } = await call('streams', { action: 'create', idempotencyKey: randomUUID() });
 const send = (text, extra = {}) => ({ action: 'send', streamId: id, id: randomUUID(), text, ...extra });
 const read = () => call('messages', { action: 'read', streamId: id });
 s.api.messages = [{ id: 8, role: 'user', content: 'Same prompt' }];
 s.api.eventsFixture = [];
 const input = send('Same prompt');
 await call('messages', input);
 const steer = send('Wait and verify', { mode: 'steer', controlRef: native.run_id });
 assert.equal((await call('messages', steer)).deliveryStatus, 'steer-queued');
 assert.deepEqual((await read()).submissionStatuses, [{ id: input.id, status: 'processing' }, { id: steer.id, status: 'steer-queued' }]);
 s.api.messages.push({ id: 9, role: 'user', content: input.text });
 s.api.state = 'completed';
 const settled = await read();
 assert.deepEqual(settled.messages.map(row => [row.id, row.deliveryStatus]), [['8', 'accepted'], ['9', 'completed']]);
 assert.deepEqual(settled.submissionStatuses, [{ id: input.id, status: 'completed', messageId: '9' }, { id: steer.id, status: 'unknown' }]);
 await s.restart();
 const next = send('This fails before it reaches the transcript');
 await call('messages', next);
 s.api.state = 'failed';
 const failure = await read();
 assert.deepEqual(failure.submissionStatuses, [{ id: next.id, status: 'failed' }]);
 assert.equal(failure.messages.at(-1).deliveryStatus, 'completed', 'the failed run does not overwrite the last successful row');
});
test('native lost admission permanently fences new submissions, including after restart',async t=>{
 const s=await setup(t);const id=(await s.service.dispatch('streams',{action:'create',idempotencyKey:randomUUID()},randomUUID())).id;
 s.api.fail=true;const input={action:'send',streamId:id,id:randomUUID(),text:'once'};
 await assert.rejects(s.service.dispatch('messages',input,randomUUID()));await s.restart();
 await assert.rejects(s.service.dispatch('messages',input,randomUUID()));
 await assert.rejects(s.service.dispatch('messages',{...input,id:randomUUID()},randomUUID()));
 assert.equal(s.api.calls.filter(c=>c.route==='/v1/runs').length,1);
 const view=await s.service.dispatch('messages',{action:'read',streamId:id},randomUUID());assert.equal(view.readOnly,true);assert.equal(view.busyUnknown,true);
});
test('native runs: the composer default `steer` on an idle new chat starts a run instead of refusing', async t => {
 const s=await setup(t);const call=(cap,input)=>s.service.dispatch(cap,input,randomUUID());
 const {id}=await call('streams',{action:'create',idempotencyKey:randomUUID(),title:'First message'});
 const runs=()=>s.api.calls.filter(c=>c.route==='/v1/runs');
 assert.deepEqual(await call('messages',{action:'send',streamId:id,id:randomUUID(),text:'hello',mode:'steer'}),{accepted:true,admissionId:native.run_id});
 assert.equal(runs().length,1);assert.equal(s.api.calls.filter(c=>c.route.endsWith('/steer')).length,0);
 // While that run is running, a steer for another (stale) run is still refused and starts nothing.
 await assert.rejects(call('messages',{action:'send',streamId:id,id:randomUUID(),text:'x',mode:'steer',controlRef:'other-run'}));
 await assert.rejects(call('messages',{action:'send',streamId:id,id:randomUUID(),text:'x',mode:'steer'}));
 assert.equal(runs().length,1);
 // Finished run: steering the finished run (the view's controlRef) becomes the next run.
 s.api.state='completed';
 await call('messages',{action:'send',streamId:id,id:randomUUID(),text:'again',mode:'steer',controlRef:native.run_id});
 assert.equal(runs().length,2);
 await assert.rejects(call('messages',{action:'send',streamId:id,id:randomUUID(),text:'x',mode:'steer',controlRef:'other-run'}));
 assert.equal(runs().length,2);
});
