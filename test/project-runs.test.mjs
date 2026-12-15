import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectRuns, recoverOrder, usageLabel, statement } from '../dashboard/public/project-runs.js';
import { sessionUsage } from '../pi-adapter/history-page.mjs';

test('Sol is paid, local GLM has operating costs and a zero is not a price',()=>{
  assert.match(usageLabel('homelab/gpt-6.1-sol',{cost:0}),/Kostenpflichtig/);
  assert.match(usageLabel('homelab/glm-5.3-flash',{cost:0}),/Lokal/);
  assert.match(usageLabel('other',{cost:0}),/nicht gemeldet/);
  assert.match(usageLabel('other',{cost:0.2}),/0.20000 USD/);
});

test('aggregate session tokens are not priced using the last model',()=>{
  const sol=statement({model:'homelab/gpt-6.1-sol',totals:{input:389089,output:9182,cacheRead:2557846,cost:0}});
  assert.equal(sol.amount,0);assert.equal(sol.partial,true);
  assert.equal(sol.rows[0].source,'unpriced');
  const local=statement({model:'homelab/glm-5.3-flash',totals:{input:10,output:2,cost:0}});
  assert.equal(local.rows[0].source,'unpriced');
  assert.doesNotMatch(local.label,/Lokal/);
  const priced=statement({ledger:{rows:[{source:'reported',nanos:10000000},{source:'catalog',nanos:50000000}]}});
  assert.equal(priced.amount,0.06);assert.equal(priced.partial,false);
});

test('Pi history prices Sol per turn, never charges local GLM tokens as Sol',()=>{
  const entries=['homelab/glm-5.3-flash','homelab/gpt-6.1-sol'].map((model,i)=>({id:String(i),parentId:i?'0':undefined,type:'message',message:{role:'assistant',model,usage:{input:15544,output:119,cacheRead:0,cacheWrite:0}}}));
  const bill=statement(sessionUsage(entries,'1'));
  assert.equal(bill.amount,0.032278);assert.equal(bill.partial,true);
  assert.deepEqual(bill.rows.map(r=>r.source),['catalog','local']);
});

test('missing cache counters stay unknown and catalog billing is incomplete', async () => {
  for (const missing of ['cacheRead', 'cacheWrite']) {
    const complete = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
    const incomplete = { ...complete };
    delete incomplete[missing];
    const entries = [
      { id: 'a', type: 'message', message: { role: 'assistant', model: 'gpt-6.1-sol', usage: incomplete } },
      { id: 'b', parentId: 'a', type: 'message', message: { role: 'assistant', model: 'gpt-6.1-sol', usage: complete } },
    ];
    const usage = sessionUsage(entries, 'b');
    assert.ok(usage.ledger.incompleteCounters.includes(missing));
    const bill = statement(usage);
    assert.equal(bill.partial, true);
    assert.deepEqual(bill.rows.map(r => r.source), ['catalog', 'unpriced']);
    const result = await inspectRuns([{ id: 'c', sessions: [{ agent: 'a', stream: 's' }] }], async () => ({ usage }));
    assert.equal(result.missing, 1);
    assert.equal(result.runs[0].bill.partial, true);
  }
});

test('history retains assistant turns without usage as unpriced', () => {
  const entries = [
    { id: 'a', type: 'message', message: { role: 'assistant', model: 'paid', usage: { input: 10, output: 1, cost: { total: 0.02 } } } },
    { id: 'b', parentId: 'a', type: 'message', message: { role: 'assistant', model: 'homelab/glm-5.3-flash', stopReason: 'error' } },
  ];
  const usage = sessionUsage(entries, 'b');
  const bill = statement(usage);
  assert.equal(bill.amount, 0.02);
  assert.equal(bill.partial, true);
  assert.match(bill.label, /unvollständig/);
  assert.deepEqual(bill.rows.map(r => [r.model, r.source, r.answers]), [
    ['homelab/glm-5.3-flash', 'unpriced', 1], ['paid', 'reported', 1],
  ]);
  assert.equal(usage.tokens, 11);
});

test('historical mixed-cost totals remain partial in run billing', async () => {
  const entries = [
    { id: 'a', type: 'message', message: { role: 'assistant', model: 'paid', usage: { input: 10, output: 1, cost: { total: 0.02 } } } },
    { id: 'b', parentId: 'a', type: 'message', message: { role: 'assistant', model: 'paid', usage: { input: 20, output: 2 } } },
  ];
  const usage = sessionUsage(entries, 'b');
  const result = await inspectRuns([{ id: 'c', sessions: [{ agent: 'a', stream: 's' }] }], async () => ({ usage }));
  assert.equal(result.runs[0].bill.amount, 0.02);
  assert.equal(result.runs[0].bill.partial, true);
  assert.match(result.runs[0].bill.label, /unvollständig/);
  assert.equal(result.missing, 1);
});

test('failed reads retain session identity without adding usage', async () => {
  const cards = [{ id: 'card', sessions: [{ agent: 'a', stream: 'failed' }, { agent: 'a', stream: 'failed' }, { agent: 'a', stream: 'ok' }] }];
  const result = await inspectRuns(cards, async (_agent, _cap, { streamId }) => {
    if (streamId === 'failed') throw Error('unavailable');
    return { usage: { totals: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.01 } } };
  });
  assert.equal(result.missing, 2); // failed read and partial aggregate
  assert.equal(result.runs.length, 2);
  assert.deepEqual(result.runs.filter(r => r.readFailed).map(({ card, agent, streamId }) => ({ card, agent, streamId })), [{ card: 'card', agent: 'a', streamId: 'failed' }]);
  assert.equal(result.totals.input, 1);
  assert.equal(result.totals.cost, 0.01);
});

test('session totals counted once, exact open order resumed only after recheck', async () => {
  const session = { agent: 'a', stream: 's', current: true, messageId: 'm', expectedPrefix: 'Task 1.' };
  let other = false, queued = false, activity = false;
  let busy = false;
  const writes = [];
  const peer = async (id, cap, input) => {
    assert.equal(id, 'a');
    assert.equal(cap, 'messages');
    assert.equal(input.streamId, 's');
    if (input.action === 'read')
      return {
        activity, messages: [{ role: 'user', id: 'm', text: 'Task 1.' }],
        usage: { totals: { input: 120, output: 4, cacheRead: 30, cost: 0.03 } },
      };
    if (input.action === 'work')
      return {
        records: [
          { state: busy ? 'active' : 'open', goal: 'Task 1.', orderId: 'existing', actions: ['start'] },
          ...(queued ? [{ state: 'queued' }] : []),
          ...(other ? [{ state: 'open', orderId: 'other', actions: ['start'] }] : []),
        ],
      };
    writes.push(input);
    busy = true;
  };
  const { runs, totals } = await inspectRuns(
    [{ id: 't', lane: 'in_progress', sessions: [session, session] }],
    peer,
  );
  assert.equal(totals.input, 120);
  assert.equal(totals.cost, 0.03);
  assert.equal(runs.length, 1);
  other = true;
  await assert.rejects(recoverOrder(peer, runs[0], 'existing'));
  other = false; queued = true;
  await assert.rejects(recoverOrder(peer, runs[0], 'existing'));
  queued = false; activity = true;
  await assert.rejects(recoverOrder(peer, runs[0], 'existing'));
  activity = false;
  await recoverOrder(peer, runs[0], 'existing');
  await assert.rejects(recoverOrder(peer, runs[0], 'existing'));
  assert.deepEqual(writes, [{ action: 'order', streamId: 's', orderId: 'existing', op: 'start' }]);
});
