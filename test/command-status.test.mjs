import test from 'node:test';
import assert from 'node:assert/strict';
import { commandStatus } from '../pi-adapter/command-status.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { historyPage, historyOutline, historyAround } from '../pi-adapter/history-page.mjs';
import { projectEntries } from '../pi-adapter/service.mjs';
import { createStreamState } from '../dashboard/public/stream-state.js';

test('agent-neutral status survives reconnect, no fake turn or cross-session events', () => {
 const log = createEventLog(), runs = commandStatus(log);
 const state = createStreamState({ fetchChanges:async () => ({events:[]}), reload:async () => {} });
 const event = {runId:'one',command:'commit-and-push',state:'running',phase:'Review',done:2,total:4,seq:1};
 runs.report('a',event);
 runs.report('b',{...event,state:'failed'});
 state.reset('a',{...runs.page('a'),stream:log.head('a')});
 assert.equal(state.view.commands[0].done,2);
 const cursor = log.head('a');
 runs.report('a',{...event,seq:2,state:'blocked'});
 runs.report('a',{...event,seq:3});
 for (const item of log.since('a',cursor.seq,{epoch:cursor.epoch}).events) state.receive(item);
 assert.equal(state.view.commands.length,1);
 assert.equal(state.view.commands[0].state,'blocked');
 assert.equal(state.view.activity.busy,false);
 assert.equal(runs.summary('b').command.state,'failed');
 assert.deepEqual(state.view.messages,[]);
 for (let i=0;i<15;i++) runs.report('other',{...event,runId:String(i),state:i===0?'running':'completed'});
 assert.equal(runs.summary('other').command.runId,'0');
 assert.equal(runs.page('other').commands.length,12);
});

test('both history projections admit only explicit safe Git receipts', () => {
 const base = { type:'custom_message',display:true,customType:'commit-and-push-result',content:'PRIVATE\nFinal state: PASS' };
 const entries = [{...base,id:'a'},{...base,id:'b',parentId:'a',display:false},{...base,id:'c',parentId:'b',customType:'delivery-repository-handoff'}];
 const outline = historyOutline(entries,'c');
 assert.equal(outline.total,1);
 assert.deepEqual(outline.marks,[]);
 for (const rows of [historyPage(entries,'c').messages,projectEntries(entries,'c'),historyAround(entries,'c','a').messages]) {
  assert.deepEqual(rows.map(row => row.id),['a']);
  assert.equal(rows[0].text,'/commit-and-push · Final state: PASS');
  assert.equal(rows[0].notice,true);
 }
});
