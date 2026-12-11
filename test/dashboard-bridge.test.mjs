import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanToolList, connectDashboardTools } from '../dashboard/public/dashboard-bridge.js';
import { setDashboardContext, getDashboardContext, withDashboardContext } from '../dashboard/public/dashboard-context.js';

test('tool list: only valid names; anything not marked read counts as write; bounded; no duplicates', () => {
  const list = cleanToolList({ tools: [{ name: 'a', kind: 'read' }, { name: 'a', kind: 'write' }, { name: 'b' }, { name: 'c', kind: 'READ' }, { name: 'bad name' }, { name: '' }, null, { name: 5 }, { name: 'x'.repeat(81) }] });
  assert.deepEqual(list, [{ name: 'a', kind: 'read' }, { name: 'b', kind: 'write' }, { name: 'c', kind: 'write' }]);
  assert.equal(cleanToolList({ tools: Array.from({ length: 200 }, (_, i) => ({ name: 't' + i, kind: 'read' })) }).length, 64);
  for (const odd of [undefined, null, {}, { tools: 'x' }, []]) assert.deepEqual(cleanToolList(odd), []);
});

test('absent context, successful empty discovery and failed discovery never grant tools', async () => {
  const absent = await connectDashboardTools({});
  assert.deepEqual(absent.tools, []);
  assert.equal(absent.discoveryFailed, false);
  for (const [response, discoveryFailed] of [[{ tools: [] }, false], [undefined, true], [new Error('unsupported capability'), true]]) {
    const sent = [];
    const link = await connectDashboardTools({ agentId: 'a', streamId: 's', request: async (capability, input) => {
      sent.push([capability, input]);
      if (response instanceof Error) throw response;
      return response;
    } });
    assert.deepEqual(link.tools, []);
    assert.equal(link.discoveryFailed, discoveryFailed);
    await assert.rejects(link.call('anything', {}), /Unknown dashboard tool/);
    assert.deepEqual(sent, [['messages', { action: 'dashboard-tools', op: 'list', streamId: 's' }]]);
  }
});

test('calls go through the agent request path with its id; unlisted tools never leave the browser', async () => {
  const sent = [];
  const request = async (capability, input) => { sent.push([capability, input]); return input.op === 'list' ? { tools: [{ name: 'list_tickets', kind: 'read' }] } : { result: { rows: [1] } }; };
  const link = await connectDashboardTools({ agentId: 'pi-host', streamId: 's1', request });
  assert.deepEqual(await link.call('list_tickets', { q: 1 }), { rows: [1] });
  await assert.rejects(link.call('delete_all', {}), /Unknown dashboard tool/);
  assert.deepEqual(sent, [['messages', { action: 'dashboard-tools', op: 'list', streamId: 's1' }], ['messages', { action: 'dashboard-tools', op: 'call', streamId: 's1', tool: 'list_tickets', args: { q: 1 }, readOnly: true }]]);
});

test('an app calling the agent-side mcp__ name reaches its one hashed dashboard tool; ambiguous stays unknown', async () => {
  const sent = [];
  const hashed = 'mcph_b9cd5891a2b3c4d5_mail_reports_mail_reports_status';
  const request = async (capability, input) => { sent.push(input); return input.op === 'list' ? { tools: [{ name: hashed, kind: 'read' }] } : { result: { ok: 1 } }; };
  const link = await connectDashboardTools({ agentId: 'a', streamId: 's', request });
  assert.deepEqual(await link.call('mcp__mail_reports__mail_reports_status', {}), { ok: 1 });
  assert.equal(sent.at(-1).tool, hashed); assert.equal(sent.at(-1).readOnly, true);
  await assert.rejects(link.call('mcp__other__thing', {}), /Unknown dashboard tool mcp__other__thing/);
  const two = await connectDashboardTools({ agentId: 'a', streamId: 's', request: async () => ({ tools: [{ name: 'mcph_0000000000000000_a_b', kind: 'read' }, { name: 'mcph_1111111111111111_a_b', kind: 'read' }] }) });
  await assert.rejects(two.call('mcp__a__b', {}), /Unknown dashboard tool/);
});

test('context needs both an agent and a request function', () => {
  setDashboardContext({ agentId: 'a' }); assert.equal(getDashboardContext(), undefined);
  setDashboardContext({ request() {} }); assert.equal(getDashboardContext(), undefined);
  const request = () => {}; setDashboardContext({ agentId: 'a', request }); assert.equal(getDashboardContext(), undefined, 'a conversation id is required');
  setDashboardContext({ agentId: 'a', streamId: 's', request, extra: 1 }); assert.deepEqual(getDashboardContext(), { agentId: 'a', streamId: 's', request });
  setDashboardContext(undefined); assert.equal(getDashboardContext(), undefined);
});

test('the context exists only while rendering, also after a throw, and never leaks to the next message', () => {
  const request = () => {};
  assert.equal(withDashboardContext({ agentId: 'a', streamId: 's', request }, () => getDashboardContext()?.agentId), 'a');
  assert.equal(getDashboardContext(), undefined);
  assert.throws(() => withDashboardContext({ agentId: 'a', streamId: 's', request }, () => { throw new Error('render failed'); }), /render failed/);
  assert.equal(getDashboardContext(), undefined);
});

test('a write tool is never declared read-only, a read tool is (so polling stays on the read path)', async () => {
  const sent = [];
  const request = async (capability, input) => { sent.push(input); return input.op === 'list' ? { tools: [{ name: 'list_tickets', kind: 'read' }, { name: 'close_ticket', kind: 'write' }] } : { result: 1 }; };
  const link = await connectDashboardTools({ agentId: 'a', streamId: 's', request });
  await link.call('list_tickets', {}); await link.call('close_ticket', { id: 1 });
  assert.equal(sent[1].readOnly, true);
  assert.equal('readOnly' in sent[2], false);
});
