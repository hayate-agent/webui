import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createReactions } from '../hermes-adapter/reactions.mjs';
import { operationJournal } from '../hermes-adapter/state.mjs';

test('reaction annotations resolve older native rows and session scope; concurrent adds wake once', async t => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'hermes-annotations-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let wakes=0, events=0, ready=0;
 const module = await createReactions({directory,journal:await operationJournal(directory),writable:id=>id==='owned',
  page:async(id,cursor)=>cursor?{messages:[{id:'4',role:'assistant',text:'Older answer'}]}:{messages:[{id:'5',role:'user',text:'Newest'}],before:'40'},
  ready:async()=>{ready++;},wake:async()=>{wakes++;return{accepted:true};},log:{append(){events++;}},
 });
 const input={messageId:'4',emoji:'🤔'};
 const results=await Promise.all([module.react('owned',input,randomUUID()),module.react('owned',input,randomUUID())]);
 assert.equal(results.filter(r=>r.changed).length,1);assert.equal(wakes,1);assert.equal(ready,1);assert.equal(events,1);
 assert.equal(module.overlay('owned',{id:'4'}).reactions.length,1);
 assert.equal(module.overlay('other',{id:'4'}).reactions.length,0);
 const key=randomUUID();await module.react('owned',{messageId:'5',emoji:'👍'},key);
 await assert.rejects(module.react('owned',{messageId:'5',emoji:'❤️'},key),/identity conflict/);
 await assert.rejects(module.react('other',input,randomUUID()));
 await assert.rejects(module.react('owned',{...input,messageId:'999'},randomUUID()));
 assert.equal((await stat(path.join(directory,'reactions.json'))).mode & 0o777,0o600);
 await module.stop();
});

test('lost reaction wake ACK survives restart and cannot be bypassed by remove/readd or new emoji', async t => {
 const directory=await mkdtemp(path.join(os.tmpdir(),'hermes-annotations-lost-'));t.after(()=>rm(directory,{recursive:true,force:true}));let wakes=0;
 const config={directory,writable:()=>true,page:async()=>({messages:[{id:'1',role:'user',text:'Hello'}]}),ready:async()=>{},wake:async()=>{wakes++;throw Error('lost ACK');},log:{append(){}}};
 let module=await createReactions({...config,journal:await operationJournal(directory)});
 const input={messageId:'1',emoji:'😮'};assert.equal((await module.react('owned',input,randomUUID())).deliveryUnknown,true);await module.stop();
 module=await createReactions({...config,journal:await operationJournal(directory)});
 assert.equal((await module.react('owned',input,randomUUID())).deliveryUnknown,true);
 await module.react('owned',{...input,remove:true},randomUUID());
 await assert.rejects(module.react('owned',input,randomUUID()));
 await assert.rejects(module.react('owned',{...input,emoji:'🤔'},randomUUID()));
 assert.equal((await module.react('owned',{...input,emoji:'👍'},randomUUID())).woke,false);
 assert.equal(wakes,1);await module.stop();
});
