import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createToolProvider } from '../dashboard/public/dashboard-tools.js';

const tools = [{ name: 'list_tickets', kind: 'read' }, { name: 'close_ticket', kind: 'write' }, { name: 'mystery' }];
const setup = () => {
  const calls = [], log = [];
  const provider = createToolProvider({ tools, call: async (name, args) => { calls.push([name, args]); return { ok: name }; }, audit: entry => log.push(entry) });
  return { provider, calls, log };
};

test('every tool the agent offers runs at once: reads, writes and tools without a kind', async () => {
  const { provider, calls } = setup();
  assert.deepEqual(await provider.list_tickets({ q: 1 }), { ok: 'list_tickets' });
  assert.deepEqual(await provider.close_ticket({ id: 42 }), { ok: 'close_ticket' });
  assert.deepEqual(await provider.mystery({}), { ok: 'mystery' });
  assert.deepEqual(calls, [['list_tickets', { q: 1 }], ['close_ticket', { id: 42 }], ['mystery', {}]]);
});

test('there is no confirmation step, no mode switch and no mode word anywhere in the tool code', async () => {
  const source = await readFile(new URL('../dashboard/public/dashboard-tools.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /confirm\s*[:?(]|strict|normalizeMode|DEFAULT_MODE/);
  const server = await readFile(new URL('../server/server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /dashboard-config|dashboardTools/);
});

test('tools the agent does not offer are not in the map; broken entries are ignored', () => {
  const { provider } = setup();
  assert.deepEqual(Object.keys(provider).sort(), ['close_ticket', 'list_tickets', 'mystery']);
  assert.equal(provider.delete_everything, undefined);
  const odd = createToolProvider({ tools: [null, {}, { name: '' }, { name: 5 }, { name: 'ok', kind: 'read' }], call: async () => 1 });
  assert.deepEqual(Object.keys(odd), ['ok']);
});

test('the audit line records what ran and what failed', async () => {
  const { provider, log } = setup();
  await provider.close_ticket({});
  const failing = createToolProvider({ tools, call: async () => { throw new Error('agent down'); }, audit: entry => log.push(entry) });
  await assert.rejects(failing.close_ticket({}), /agent down/);
  assert.deepEqual(log, [{ tool: 'close_ticket', kind: 'write', outcome: 'ok' }, { tool: 'close_ticket', kind: 'write', outcome: 'error' }]);
});
