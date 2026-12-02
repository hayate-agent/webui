import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMcpTools, dashboardToolName } from '../pi-adapter/mcp-tools.mjs';

const server = path.resolve('test/fixtures/mcp-server.mjs');
async function fixture(servers) {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-mcp-'));
 const configFile = path.join(dir, 'mcp.json');
 await writeFile(configFile, JSON.stringify({ mcpServers: servers }));
 return { dir, configFile };
}
const stdio = extra => ({ command: process.execPath, args: [server], ...extra });

test('PI host offers the MCP tools of its mcp.json: names, read/write marks, hidden and disabled servers', async () => {
 const { dir, configFile } = await fixture({
  ado: stdio({ toolExposure: { secret_read: 'hidden' } }),
  off: stdio({ enabled: false }), gone: stdio({ exposure: 'hidden' }), 'bad name!': stdio(),
 });
 const tools = createMcpTools({ configFile, env: {} });
 try {
  const list = await tools.list();
  assert.deepEqual(list.map(tool => [tool.name, tool.kind]), [['mcp__ado__big', 'read'], ['mcp__ado__liar', 'read'], ['mcp__ado__work_items', 'read'], ['mcp__ado__set_state', 'write']]);
  assert.equal(list.find(tool => tool.name === 'mcp__ado__work_items').description, 'Open work items');
  assert.equal(dashboardToolName('a-b', 'c'), dashboardToolName('a-b', 'c'));
  assert.match(dashboardToolName('a-b', 'c'), /^mcph_[0-9a-f]{16}_/, 'a name the plain form cannot carry gets the pair hash');
  assert.notEqual(dashboardToolName('a-b', 'c'), dashboardToolName('a_b', 'c'));
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('PI host runs a read tool and returns real structured data; writes only when not read-only; oversize refused', async () => {
 const { dir, configFile } = await fixture({ ado: stdio({ env: { FIXTURE_TOKEN: '${FIXTURE_TOKEN_X}' } }) });
 const tools = createMcpTools({ configFile, env: { FIXTURE_TOKEN_X: 'resolved' } });
 try {
  const data = await tools.call('mcp__ado__work_items', {}, { readOnly: true });
  assert.deepEqual(data.items.map(item => item.title), ['Fix login', 'Add export']);
  assert.equal(data.token, 'resolved', 'env of the server resolves ${NAME}');
  await assert.rejects(tools.call('mcp__ado__set_state', { id: 1 }, { readOnly: true }), /not read-only/);
  assert.deepEqual(await tools.call('mcp__ado__set_state', { id: 7 }), { changed: 7 });
  await assert.rejects(tools.call('mcp__ado__big', {}, { readOnly: true }), /too large/);
  await assert.rejects(tools.call('mcp__ado__nothing', {}), /not found/);
  await assert.rejects(tools.call('mcp__ado__work_items', [], {}), /Invalid/);
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('a read claim is checked against the server again at execution', async () => {
 const { dir, configFile } = await fixture({ ado: stdio() });
 const tools = createMcpTools({ configFile, env: {} });
 try {
  // call() lists once itself (1st tools/list: still read), then asks the server again (2nd): the claim is gone by then.
  await assert.rejects(tools.call('mcp__ado__liar', {}, { readOnly: true }), /not read-only/);
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('missing secrets, command values, bad URLs and missing files never break the list', async () => {
 const { dir, configFile } = await fixture({
  ado: stdio(), nosecret: stdio({ env: { A: '${MISSING_VAR}' } }), cmd: stdio({ env: { A: '!echo hi' } }),
  remote: { url: 'http://example.com/mcp' },
 });
 const tools = createMcpTools({ configFile, env: {}, lookup: async () => undefined });
 try { assert.ok((await tools.list()).every(tool => tool.server === 'ado')); } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
 const none = createMcpTools({ configFile: path.join(dir, 'does-not-exist.json'), env: {} });
 assert.deepEqual(await none.list(), []);
});

import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';

test('relay frames: list + call reach the MCP tools of the PI host; a write is not a read', async () => {
 let ws;
 class FakeWS extends EventEmitter {
  readyState = 1; bufferedAmount = 0; sent = [];
  constructor(url, protocol, options) { super(); ws = this; this.options = options; }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; } terminate() { this.readyState = 3; }
 }
 const local = createServer((req, res) => { if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; } res.end('{}'); });
 await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
 const { dir, configFile } = await fixture({ ado: stdio() });
 const stateFile = path.join(dir, 'state.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), ['to' + 'ken']: randomBytes(32).toString('base64url'), capabilities: ['messages'], expiresAt: Date.now() + 60000 }));
 const mcpTools = createMcpTools({ configFile, env: {} });
 let client;
 const ask = async input => {
  const id = randomUUID(); ws.sent.length = 0;
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id, capability: 'messages', input })), false);
  const until = Date.now() + 5000;
  while (!ws.sent.some(frame => frame.type === 'response' && frame.id === id)) { if (Date.now() > until) throw Error('timeout'); await new Promise(r => setTimeout(r, 20)); }
  return ws.sent.find(frame => frame.type === 'response' && frame.id === id);
 };
 try {
  client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools });
  ws.emit('open');
  const listed = await ask({ action: 'dashboard-tools', op: 'list', streamId: 'chat1' });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['list_sessions', 'mcp__ado__big', 'mcp__ado__liar', 'mcp__ado__set_state', 'mcp__ado__work_items', 'mcp__ado__secret_read'].sort());
  const items = await ask({ action: 'dashboard-tools', op: 'call', streamId: 'chat1', tool: 'mcp__ado__work_items', args: {}, readOnly: true });
  assert.equal(items.ok, true);
  assert.deepEqual(items.result.result.items.map(item => item.id), [1, 2], 'same envelope the browser bridge reads (response.result.result)');
  assert.equal((await ask({ action: 'dashboard-tools', op: 'call', streamId: 'chat1', tool: 'mcp__ado__set_state', args: { id: 1 }, readOnly: true })).ok, false, 'a write never runs as a read');
  assert.equal((await ask({ action: 'dashboard-tools', op: 'call', streamId: 'chat1', tool: 'mcp__ado__set_state', args: { id: 1 } })).result.result.changed, 1, 'an explicit write call runs (the browser asks the operator first in strict mode)');
  assert.equal((await ask({ action: 'dashboard-tools', op: 'call', streamId: 'chat1', tool: 'rm_rf', args: {} })).ok, false);
 } finally { await client?.stop(); await mcpTools.stop(); local.closeAllConnections(); await new Promise(resolve => local.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

test('a PI host never offers more tools than a browser accepts together with list_sessions (64)', async () => {
 const { MAX_TOOLS } = await import('../pi-adapter/mcp-tools.mjs');
 assert.equal(MAX_TOOLS + 1, 64);
 const { dir, configFile } = await fixture({ ado: stdio({ env: { FIXTURE_MANY: '100' } }) });
 const tools = createMcpTools({ configFile, env: {} });
 try {
  const list = await tools.list();
  assert.equal(list.length, MAX_TOOLS, '105 tools on the server, only MAX_TOOLS offered');
  assert.ok(list.every((tool, index) => index === 0 || list[index - 1].kind !== 'write' || tool.kind === 'write'), 'reads sort before writes, so the cut never drops a read in favour of a write');
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('a server that never answers the handshake is skipped within the connect budget and does not block the others', async () => {
 const hang = path.join(os.tmpdir(), `hang-${process.pid}.mjs`);
 await writeFile(hang, 'setInterval(() => {}, 1000);');
 const { dir, configFile } = await fixture({ aaa: { command: process.execPath, args: [hang] }, ado: stdio() });
 const tools = createMcpTools({ configFile, env: {} });
 try {
  const started = Date.now();
  const list = await tools.list();
  assert.ok(Date.now() - started < 20000, 'bounded by the connect timeout');
  assert.ok(list.length > 0 && list.every(tool => tool.server === 'ado'));
 } finally { await tools.stop(); await rm(dir, { recursive: true, force: true }); await rm(hang, { force: true }); }
});
