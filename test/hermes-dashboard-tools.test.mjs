import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHermesMcpTools, readHermesServers, toolFilter } from '../hermes-adapter/mcp-config.mjs';

const server = path.resolve('test/fixtures/mcp-server.mjs');
async function home(yaml, files = {}) {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-mcp-'));
 await writeFile(path.join(dir, 'config.yaml'), yaml);
 for (const [name, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await writeFile(path.join(dir, name), content); }
 return dir;
}
const stdioYaml = (extra = '') => `mcp_servers:\n  ado:\n    command: ${process.execPath}\n    args: [${server}]\n${extra}`;

test('Hermes host offers the MCP servers of its config.yaml with the same names and read/write marks as PI', async () => {
 const dir = await home(stdioYaml() + '  off:\n    command: x\n    enabled: false\n  gone:\n    enabled: true\ngateway:\n  port: 1\n');
 const tools = createHermesMcpTools({ home: dir, env: {} });
 try {
  const list = await tools.list();
  assert.deepEqual(list.map(tool => [tool.name, tool.kind]), [['mcp__ado__big', 'read'], ['mcp__ado__liar', 'read'], ['mcp__ado__secret_read', 'read'], ['mcp__ado__work_items', 'read'], ['mcp__ado__set_state', 'write']]);
  const data = await tools.call('mcp__ado__work_items', {}, { readOnly: true });
  assert.deepEqual(data.items.map(item => item.title), ['Fix login', 'Add export'], 'a real read against the real server');
  await assert.rejects(tools.call('mcp__ado__set_state', { id: 1 }, { readOnly: true }), /not read-only/);
  assert.deepEqual(await tools.call('mcp__ado__set_state', { id: 7 }), { changed: 7 });
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('Hermes tools.include / tools.exclude (names and globs) decide which tools are offered, like Hermes itself', async () => {
 assert.equal(toolFilter(undefined), undefined);
 assert.equal(toolFilter({ include: [] })('x'), false, 'an explicit empty whitelist registers nothing');
 assert.equal(toolFilter({ include: ['work_*'] })('work_items'), true);
 assert.equal(toolFilter({ include: ['work_*'], exclude: ['work_items'] })('work_items'), true, 'include wins over exclude');
 assert.equal(toolFilter({ exclude: ['*_read'] })('secret_read'), false);
 const dir = await home(stdioYaml('    tools:\n      exclude: ["secret_*", big, liar]\n'));
 const tools = createHermesMcpTools({ home: dir, env: {} });
 try { assert.deepEqual((await tools.list()).map(tool => tool.name), ['mcp__ado__work_items', 'mcp__ado__set_state']); }
 finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('${NAME} in a Hermes server comes from the environment, else from Hermes\' own .env', async () => {
 const dir = await home(stdioYaml('    env:\n      FIXTURE_TOKEN: ${FROM_DOTENV}\n'), { '.env': 'OTHER=1\nFROM_DOTENV="from-env-file"\n' });
 const tools = createHermesMcpTools({ home: dir, env: {} });
 try { assert.equal((await tools.call('mcp__ado__work_items', {}, { readOnly: true })).token, 'from-env-file'); }
 finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('an OAuth server is offered only with a still valid token Hermes stored; the adapter never refreshes it', async () => {
 const yaml = 'mcp_servers:\n  notion:\n    url: https://mcp.example.test/mcp\n    auth: oauth\n';
 const now = 1_800_000_000_000;
 const valid = await home(yaml, { 'mcp-tokens/notion.json': JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_at: now / 1000 + 3600 }) });
 const expired = await home(yaml, { 'mcp-tokens/notion.json': JSON.stringify({ access_token: 'tok', expires_at: now / 1000 - 5 }) });
 const none = await home(yaml);
 try {
  const [one] = await readHermesServers({ home: valid, now });
  assert.equal(one.name, 'notion'); assert.equal(one.config.headers.Authorization, 'Bearer tok');
  assert.deepEqual(await readHermesServers({ home: expired, now }), [], 'expired: unavailable until Hermes renews it');
  assert.deepEqual(await readHermesServers({ home: none, now }), [], 'no token: unavailable');
 } finally { for (const dir of [valid, expired, none]) await rm(dir, { recursive: true, force: true }); }
});

test('a missing or broken config.yaml means no tools, never an error', async () => {
 const dir = await home('mcp_servers: [unclosed\n  : :');
 const tools = createHermesMcpTools({ home: dir, env: {} });
 try { assert.deepEqual(await tools.list(), []); assert.deepEqual(await readHermesServers({ home: path.join(dir, 'nowhere') }), []); }
 finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

// The service end: the dispatch the relay calls. Native Hermes API replaced by a stub; the MCP server behind the tools is real.
import { createRunsService } from '../hermes-adapter/runs-service.mjs';
import { startHermesRelay } from '../hermes-adapter/relay.mjs';

test('the native-runs service lists and runs Hermes MCP tools for a selected conversation, and for nothing else', async () => {
 const hermes = await home(stdioYaml());
 const state = await mkdtemp(path.join(os.tmpdir(), 'hermes-state-'));
 const id = 'sess_' + 'a'.repeat(16);
 const features = Object.fromEntries(['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'run_steer', 'run_approval_response', 'session_resources'].map(key => [key, true]));
 features.runs_idempotency = { durable: true };
 const api = { async json(method, route) { if (route === '/v1/capabilities') return { features }; if (route === '/api/sessions/' + id) return { session: { id, title: 'T' } }; throw Error('unexpected ' + route); }, events: () => new Promise(() => {}), async stop() {} };
 const mcpTools = createHermesMcpTools({ home: hermes, env: {} });
 const service = await createRunsService({ api, directory: state, sharedSessions: [id], nativeUrl: 'http://127.0.0.1:1', mcpTools });
 try {
  await assert.rejects(service.dispatch('messages', { action: 'dashboard-tools', op: 'list', streamId: id }), 'a conversation that is not selected gets nothing');
  await service.dispatch('messages', { action: 'sessions', operation: 'set', sessionId: id, status: 'active' }).catch(() => {});
  const list = await service.dispatch('messages', { action: 'dashboard-tools', op: 'list', streamId: id });
  assert.deepEqual(list.tools.map(tool => tool.name), ['mcp__ado__big', 'mcp__ado__liar', 'mcp__ado__secret_read', 'mcp__ado__work_items', 'mcp__ado__set_state']);
  const read = await service.dispatch('messages', { action: 'dashboard-tools', op: 'call', streamId: id, tool: 'mcp__ado__work_items', args: {}, readOnly: true });
  assert.equal(read.result.items.length, 2);
  assert.deepEqual((await service.dispatch('messages', { action: 'dashboard-tools', op: 'call', streamId: id, tool: 'mcp__ado__set_state', args: { id: 3 } })).result, { changed: 3 });
  await assert.rejects(service.dispatch('messages', { action: 'dashboard-tools', op: 'call', streamId: id, tool: 'mcp__ado__set_state', args: { id: 3 }, readOnly: true }), /not read-only/, 'a write cannot pass as a read');
  await assert.rejects(service.dispatch('messages', { action: 'dashboard-tools', op: 'call', streamId: id, tool: 'rm_rf', args: {} }), /not found/);
  await assert.rejects(service.dispatch('messages', { action: 'dashboard-tools', op: 'bogus', streamId: id }));
 } finally { await service.stop(); await rm(hermes, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); }
});
