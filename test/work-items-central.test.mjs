import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboard } from '../server/server.mjs';
import { memoryStorage, sqliteStorage, openStorage, registerStorageBackend } from '../server/work-items/storage.mjs';
import { createWorkItemsService, connectionFor, PERMISSIONS } from '../server/work-items/service.mjs';
import { startCentralWorkItems, instanceId } from '../server/work-items/index.mjs';
import { mcpTools } from '../server/work-items/mcp.mjs';
import { ops } from '../server/work-items/contract.mjs';
import { installPrompt, serverName } from '../server/work-items/install.mjs';
import { syncCentralWorkItems, stableUuid } from '../dashboard/public/work-items-central.js';
import { centralWorkItemsConnector, jsonServers, yamlServers, CENTRAL_FEATURE } from '../pi-adapter/work-items-central.mjs';
import { withMcpServerControls } from '../hermes-adapter/mcp-server.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';
import { createHermesMcpTools } from '../hermes-adapter/mcp-config.mjs';

const operator = { kind: 'operator' };
const agent = id => ({ kind: 'agent', id });
const temp = async t => { const directory = await mkdtemp(path.join(tmpdir(), 'wi-central-')); t.after(() => rm(directory, { recursive: true, force: true })); return directory; };
const userRef = async (service, name) => {
  const { users } = await service.tool(operator, 'list_assignable_users', {});
  return (users.find(u => u.name === name) ?? assert.fail(`no user ${name}: ${JSON.stringify(users)}`)).ref;
};

// The plugin's operations (plugins work-items/contract.mjs, origin/main dde67b8): the central service offers exactly these.
const PLUGIN_OPS = Object.keys(ops);

test('connection ID is derived per WebUI instance, never the fixed name webui-central', () => {
  const a = connectionFor('instance-aaaa-1111'), b = connectionFor('instance-bbbb-2222');
  assert.match(a, /^webui-[0-9a-f]{16}$/); assert.notEqual(a, b); assert.equal(a, connectionFor('instance-aaaa-1111'));
  assert.notEqual(a, 'webui-central');
  assert.equal(serverName(a), `work-items-${a}`);
  assert.throws(() => connectionFor('x'), /Invalid WebUI instance ID/);
});

test('two WebUIs on one store never see each other\'s data, grants or ACLs', async () => {
  const storage = memoryStorage();
  const a = createWorkItemsService({ storage, instanceId: 'instance-aaaa-1111', label: 'A' });
  const b = createWorkItemsService({ storage, instanceId: 'instance-bbbb-2222', label: 'B' });
  // The same agent is a member of both WebUIs.
  a.syncAgents([{ id: 'peter', name: 'Peter' }]); b.syncAgents([{ id: 'peter', name: 'Peter' }]);
  const created = await a.tool(agent('peter'), 'create_task', { title: 'Only in A' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.deepEqual((await b.tool(agent('peter'), 'list_tasks', {})).tasks, []);
  assert.equal((await a.tool(agent('peter'), 'list_tasks', {})).tasks.length, 1);
  // A reference of WebUI A is not resolvable at WebUI B.
  const foreign = await b.tool(agent('peter'), 'get_task', { task: created.task.ref });
  assert.equal(foreign.ok, false);
  // A grant of WebUI A does not authenticate at WebUI B.
  const grant = a.issueGrant('peter');
  assert.deepEqual(a.authenticate(grant.token), agent('peter'));
  assert.equal(b.authenticate(grant.token), undefined);
  // ACLs are per WebUI as well.
  a.setAcl(operator, 'default', [{ principal: 'operator', permissions: ['read'] }]);
  assert.equal(a.getAcl(operator, 'default').default, false);
  assert.equal(b.getAcl(operator, 'default').default, true);
});

test('default ACL: every connected agent may do everything; agents leaving the WebUI nothing', async () => {
  const service = createWorkItemsService({ storage: memoryStorage(), instanceId: 'instance-aaaa-1111' });
  service.syncAgents([{ id: 'peter', name: 'Peter' }, { id: 'hermes', name: 'Hermes', agentType: 'hermes' }]);
  assert.deepEqual([...service.permissions(agent('peter'))], PERMISSIONS);
  assert.deepEqual([...service.permissions(agent('hermes'))], PERMISSIONS);
  assert.deepEqual(service.permissions(agent('stranger')).size, 0);
  assert.deepEqual(service.getAcl(agent('peter'), 'default'), { project: 'default', default: true, entries: [{ principal: 'agents', permissions: PERMISSIONS }] });
  // An agent creates a project, a task in it and assigns another agent.
  const project = await service.tool(agent('peter'), 'create_project', { title: 'Shared' });
  assert.equal(project.ok, true, JSON.stringify(project));
  const hermes = await userRef(service, 'Hermes');
  const task = await service.tool(agent('peter'), 'create_task', { project: project.project.ref, title: 'Do it', assignees: [hermes] });
  assert.equal(task.ok, true, JSON.stringify(task)); assert.deepEqual(task.task.assignees, [hermes]);
  // The assigned agent sees the durable assignment event (pull), and it is pending for the AgentLink push.
  const events = await service.tool(agent('hermes'), 'list_assignment_events', {});
  assert.equal(events.ok, true, JSON.stringify(events));
  assert.equal(events.events.length, 1); assert.equal(events.events[0].task.ref, task.task.ref);
  assert.equal(service.pending('hermes').length, 1); assert.equal(service.pending('peter').length, 0);
  // Leaving the WebUI roster removes every right.
  service.syncAgents([{ id: 'peter', name: 'Peter' }]);
  assert.equal(service.permissions(agent('hermes')).size, 0);
  assert.equal((await service.tool(agent('hermes'), 'list_tasks', {})).tasks.length, 0);
});

test('assignment push re-checks the current read permission (ACL change after assignment stops delivery)', async () => {
  const service = createWorkItemsService({ storage: memoryStorage(), instanceId: 'instance-aaaa-1111' });
  service.syncAgents([{ id: 'peter', name: 'Peter' }, { id: 'hermes', name: 'Hermes', agentType: 'hermes' }]);
  const created = await service.tool(agent('peter'), 'create_project', { title: 'Locked later' });
  const projectId = Buffer.from(created.project.ref.split('.').at(-1), 'base64url').toString();
  const hermes = await userRef(service, 'Hermes');
  const task = await service.tool(agent('peter'), 'create_task', { project: created.project.ref, title: 'Secret', assignees: [hermes] });
  assert.equal(task.ok, true, JSON.stringify(task));
  assert.equal(service.pending('hermes').length, 1);
  service.setAcl(operator, projectId, [{ principal: 'agent:peter', permissions: ['read', 'write', 'manage'] }]);
  assert.equal(service.pending('hermes').length, 0, 'no push for a project the agent can no longer read');
  service.setAcl(operator, projectId, []);
  assert.equal(service.pending('hermes').length, 1, 'default ACL restored: delivery resumes');
});

test('pending scans beyond stale and other agents events without retiring temporarily restricted assignments', async () => {
  const storage = memoryStorage();
  const service = createWorkItemsService({ storage, instanceId: 'instance-aaaa-1111' });
  service.syncAgents([{ id: 'peter', name: 'Peter' }, { id: 'hermes', name: 'Hermes' }]);
  const peter = await userRef(service, 'Peter'), hermes = await userRef(service, 'Hermes');
  const held = await service.tool(operator, 'create_task', { title: 'Held', assignees: [peter] });
  service.setAcl(operator, 'default', [{ principal: 'agent:hermes', permissions: PERMISSIONS }]);
  for (let i = 0; i < 1000; i++) storage.append(service.scope, { type: 'assignment_added', agent: 'peter', taskId: 'missing', detectedAt: '2026-01-01T00:00:00.000Z' });
  const valid = await service.tool(operator, 'create_task', { title: 'Valid', assignees: [hermes] });
  assert.deepEqual(service.pending('hermes').map(e => e.task.ref), [valid.task.ref]);
  assert.deepEqual(service.pending('peter'), []);
  service.setAcl(operator, 'default', []);
  assert.deepEqual(service.pending('peter').map(e => e.task.ref), [held.task.ref]);
  service.ack(service.pending('hermes')[0].id);
  assert.deepEqual(service.pending('hermes'), []);
});

test('project ACLs are defined and viewed by agents and operators through provider actions', async () => {
  const service = createWorkItemsService({ storage: memoryStorage(), instanceId: 'instance-aaaa-1111' });
  service.syncAgents([{ id: 'peter', name: 'Peter' }, { id: 'pi', name: 'PI', agentType: 'pi' }]);
  const created = await service.tool(agent('peter'), 'create_project', { title: 'Restricted' });
  // References follow the plugin format `project.<connection>.<base64url id>`; the operator HTTP route takes the raw ID.
  const project = created.project.ref, projectId = Buffer.from(project.split('.').at(-1), 'base64url').toString();
  assert.equal(project.split('.')[1], service.connection);
  const caps = await service.tool(agent('peter'), 'describe_capabilities', { project });
  assert.equal(caps.ok, true, JSON.stringify(caps));
  assert.deepEqual(caps.actions.map(a => a.id), ['board.ingest', 'board.evidence', 'board.delivery', 'board.verify_review', 'board.request_review', 'board.cancel_review_queue', 'board.review_result', 'board.capacity', 'board.decision', 'board.follow_up', 'board.contract', 'board.release', 'board.lifecycle', 'board.read', 'board.configure', 'board.delegate', 'board.plan', 'board.move',
    'knowledge.list', 'knowledge.read', 'knowledge.history', 'knowledge.create', 'knowledge.update',
    'messages.list', 'messages.read', 'messages.post', 'messages.reply', 'messages.resolve', 'webui.get_project_acl', 'webui.set_project_acl']);
  // Agent peter restricts the project: PI may only read.
  const set = await service.tool(agent('peter'), 'invoke_provider_action', { project, action: 'webui.set_project_acl',
    arguments: { entries: [{ principal: 'agent:peter', permissions: PERMISSIONS }, { principal: 'agent:pi', permissions: ['read'] }] } });
  assert.equal(set.ok, true, JSON.stringify(set)); assert.equal(set.result.default, false);
  const seen = await service.tool(agent('pi'), 'invoke_provider_action', { project, action: 'webui.get_project_acl', arguments: {} });
  assert.equal(seen.ok, true, JSON.stringify(seen));
  assert.deepEqual(seen.result.entries.map(e => e.principal), ['agent:peter', 'agent:pi']);
  const denied = await service.tool(agent('pi'), 'create_task', { project, title: 'Not allowed' });
  assert.equal(denied.ok, false); assert.equal(denied.error.code, 'forbidden');
  const deniedAcl = await service.tool(agent('pi'), 'invoke_provider_action', { project, action: 'webui.set_project_acl', arguments: { entries: [] } });
  assert.equal(deniedAcl.ok, false); assert.equal(deniedAcl.error.code, 'forbidden');
  assert.equal((await service.tool(agent('peter'), 'create_task', { project, title: 'Allowed' })).ok, true);
  assert.equal((await service.tool(agent('pi'), 'list_tasks', {})).tasks.length, 1); // read stays
  // The operator always views and manages; an empty list restores the default.
  assert.equal(service.getAcl(operator, projectId).default, false);
  assert.equal(service.setAcl(operator, projectId, []).default, true);
  assert.equal((await service.tool(agent('pi'), 'create_task', { project, title: 'Allowed again' })).ok, true);
  assert.throws(() => service.setAcl(operator, projectId, [{ principal: 'root', permissions: ['read'] }]));
});

test('agent tools are identical to the local plugin tools (operations, schemas, results, provider actions)', async () => {
  assert.ok(['list_projects', 'create_project', 'set_task_assignees', 'list_assignment_events', 'invoke_provider_action', 'describe_capabilities'].every(op => PLUGIN_OPS.includes(op)));
  assert.deepEqual(mcpTools().map(t => t.name), PLUGIN_OPS);
  for (const tool of mcpTools()) assert.deepEqual(tool.inputSchema, ops[tool.name][1]);
  const service = createWorkItemsService({ storage: memoryStorage(), instanceId: 'instance-aaaa-1111' });
  service.syncAgents([{ id: 'peter', name: 'Peter' }]);
  const providers = await service.tool(agent('peter'), 'list_providers', {});
  assert.equal(providers.ok, true, JSON.stringify(providers));
  assert.ok(JSON.stringify(providers).includes(service.connection));
  const created = await service.tool(agent('peter'), 'create_task', { title: 'Task' });
  const comment = await service.tool(agent('peter'), 'invoke_provider_action', { task: created.task.ref, action: 'internal.add_comment', arguments: { text: 'hi' } });
  assert.equal(comment.ok, true, JSON.stringify(comment));
  const comments = await service.tool(agent('peter'), 'invoke_provider_action', { task: created.task.ref, action: 'internal.list_comments', arguments: {} });
  assert.equal(comments.result[0].text, 'hi');
  const moved = await service.tool(agent('peter'), 'invoke_provider_action', { task: created.task.ref, action: 'internal.set_status', arguments: { status: 'in_progress' } });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal((await service.tool(agent('peter'), 'complete_task', { task: created.task.ref })).task.completed, true);
  assert.equal((await service.tool(agent('peter'), 'reopen_task', { task: created.task.ref })).task.completed, false);
  const invalid = await service.tool(agent('peter'), 'create_task', {});
  assert.equal(invalid.ok, false); assert.equal(invalid.error.code, 'invalid_input');
});

test('SQLite store lives in the backend data directory, persists, separates scopes and prunes', async t => {
  const directory = await temp(t);
  let now = Date.parse('2026-12-01T00:00:00Z');
  const retention = { completedTaskMs: 1000, eventMs: 1000 };
  const storage = await openStorage('sqlite', { directory });
  assert.equal(storage.backend, 'sqlite'); assert.equal(storage.file, path.join(directory, 'work-items.sqlite'));
  assert.equal((await stat(storage.file)).mode & 0o777, 0o600);
  const service = createWorkItemsService({ storage, instanceId: 'instance-aaaa-1111', now: () => now, retention, grantMs: 500 });
  service.syncAgents([{ id: 'peter', name: 'Peter' }]);
  const done = await service.tool(agent('peter'), 'create_task', { title: 'Done', assignees: [await userRef(service, 'Peter')] });
  assert.equal(done.ok, true, JSON.stringify(done));
  await service.tool(agent('peter'), 'complete_task', { task: done.task.ref });
  const open = await service.tool(agent('peter'), 'create_task', { title: 'Open' });
  const grant = service.issueGrant('peter');
  storage.close();
  // Reopened: data persisted.
  const reopened = await sqliteStorage({ directory });
  t.after(() => reopened.close());
  const again = createWorkItemsService({ storage: reopened, instanceId: 'instance-aaaa-1111', now: () => now, retention });
  assert.equal((await again.tool(agent('peter'), 'list_tasks', {})).tasks.length, 2);
  assert.deepEqual(again.authenticate(grant.token), agent('peter'));
  assert.equal(again.pending('peter').length, 1);
  // Another WebUI in the same file sees nothing.
  const other = createWorkItemsService({ storage: reopened, instanceId: 'instance-bbbb-2222' });
  other.syncAgents([{ id: 'peter', name: 'Peter' }]);
  assert.equal((await other.tool(agent('peter'), 'list_tasks', {})).tasks.length, 0);
  // Pruning: completed tasks and events past retention, expired grants; open tasks stay.
  now += 10000;
  const pruned = again.prune();
  assert.deepEqual(pruned, { tasks: 1, events: 1, grants: 1 });
  assert.deepEqual((await again.tool(agent('peter'), 'list_tasks', {})).tasks.map(x => x.ref), [open.task.ref]);
  assert.equal(again.authenticate(grant.token), undefined);
  assert.equal((await other.tool(operator, 'list_projects', {})).projects.length, 1, 'the other WebUI keeps its own default project');
});

test('the storage backend is exchangeable (registered backend, broken backend keeps the WebUI running)', async t => {
  const calls = [];
  registerStorageBackend('test-connector', options => { calls.push(options); return { ...memoryStorage(), backend: 'test-connector' }; });
  const directory = await temp(t);
  const started = await startCentralWorkItems({ directory, id: 'instance-aaaa-1111', label: 'Test', backend: 'test-connector', log: () => {} });
  t.after(() => started.stop());
  assert.equal(started.service.storageBackend, 'test-connector'); assert.deepEqual(calls, [{ directory }]);
  assert.throws(() => registerStorageBackend('Bad Name', () => {}), /Invalid/);
  await assert.rejects(openStorage('missing', {}), /Unknown Work Items storage backend/);
  registerStorageBackend('broken', () => { throw Error('down'); });
  const logged = [];
  const broken = await startCentralWorkItems({ directory, id: 'instance-aaaa-1111', backend: 'broken', log: m => logged.push(m) });
  assert.equal(broken.service, undefined); assert.match(logged[0], /Work Items unavailable: down/);
});

test('instance ID is created once in the data directory and reused', async t => {
  const directory = await temp(t);
  const first = await instanceId(directory);
  assert.equal(await instanceId(directory), first);
  assert.equal((await readFile(path.join(directory, 'instance-id'), 'utf8')).trim(), first);
  assert.equal(await instanceId(directory, 'explicit-instance'), 'explicit-instance');
});

test('install prompt connects exactly this WebUI under its own server name', () => {
  const connection = connectionFor('instance-aaaa-1111');
  const prompt = installPrompt({ code: 'c'.repeat(32), endpoint: 'https://webui.example/api/work-items/v1/enroll', connection, label: 'Home', mcpUrl: 'https://webui.example/api/work-items/v1/mcp', expiresAt: Date.parse('2026-12-12T10:00:00Z') });
  assert.ok(prompt.includes(`work-items-${connection}`)); assert.ok(!prompt.includes('webui-central'));
  assert.ok(prompt.includes('https://webui.example/api/work-items/v1/enroll')); assert.ok(prompt.includes('c'.repeat(32)));
});

// End to end through the WebUI backend: operator session -> roster -> enrollment -> MCP tools of the agent.
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; }
async function webui(t, { id, roster, agentRequest, addon }) {
  const directory = await temp(t);
  const backend = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth') return res.end(JSON.stringify({ authenticated: req.headers.cookie === 'session=ok', required: true }));
    if (req.url === '/api/workspace/agents') {
      const answer = roster();
      if (answer && !Array.isArray(answer)) { res.statusCode = answer.status; return res.end(answer.body); }
      return res.end(JSON.stringify({ agents: answer }));
    }
    if (agentRequest && req.url === '/api/workspace/agents/peter/request') {
      try {
        const parts = [];
        for await (const part of req) parts.push(part);
        return res.end(JSON.stringify(await agentRequest(JSON.parse(Buffer.concat(parts)), req.headers)));
      } catch { res.statusCode = 502; return res.end('{}'); }
    }
    res.statusCode = 404; res.end('{}');
  });
  const upstream = await listen(backend);
  const reserve = createServer(), origin = await listen(reserve); await new Promise(r => reserve.close(r));
  const workItems = await startCentralWorkItems({ directory, id, label: id, log: () => {} });
  workItems.addon=addon;
  const dashboard = await createDashboard({ origin, upstream, workItems });
  t.after(async () => { await dashboard.stop(); workItems.stop(); backend.closeAllConnections(); await new Promise(r => backend.close(r)); });
  const browser = (route, body) => fetch(origin + '/api/work-items/v1' + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { Connection: 'close', Origin: origin, 'X-Hayate-WebUI': '1', Cookie: 'session=ok', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const machine = (route, body, headers = {}) => fetch(origin + '/api/work-items/v1' + route, { method: 'POST', headers: { Connection: 'close', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { origin, browser, machine, service: workItems.service };
}

test('project add-on is opt-in and separates signed deliveries from operator controls', async t => {
  const opts={id:'addon-host-1234',roster:()=>[]};
  const off=await webui(t,opts);
  assert.equal((await off.machine('/hooks/test',{})).status,403);
  assert.equal((await (await off.browser('/status')).json()).projectAddon,undefined);
  let calls=0;
  const on=await webui(t,{...opts,addon:{webhook(id,headers,bytes){calls++;assert.equal(id,'test');assert.equal(bytes.toString(),'{"a":1}');return headers['x-test']==='signed'?202:403;},settings(id){return [{id}];}}});
  assert.equal((await on.machine('/hooks/test',{a:1},{'x-test':'signed'})).status,202);
  assert.equal((await on.machine('/hooks/test',{a:1})).status,403);
  assert.equal((await on.browser('/hooks/test',{})).status,403);
  assert.equal((await on.machine('/hooks/test',{a:1},{Authorization:'Bearer fake'})).status,403);
  assert.equal((await on.machine('/hooks/test',{a:'x'.repeat(270000)})).status,413);
  assert.equal(calls,2);
  assert.equal((await on.machine('/projects/default/automation',{})).status,403);
  assert.deepEqual(await (await on.browser('/projects/default/automation')).json(),{bindings:[{id:'default'}]});
});

test('WebUI backend: operator routes, enrollment, MCP tools and per-WebUI token separation', async t => {
  const roster = () => [{ id: 'peter', name: 'Peter' }, { id: 'hermes', name: 'Hermes', agentType: 'hermes' }];
  const a = await webui(t, { id: 'instance-aaaa-1111', roster });
  const b = await webui(t, { id: 'instance-bbbb-2222', roster });
  // Browser routes need the operator session.
  const anonymous = await fetch(a.origin + '/api/work-items/v1/status', { headers: { Connection: 'close', Origin: a.origin, 'X-Hayate-WebUI': '1' } });
  assert.ok([401, 403].includes(anonymous.status), String(anonymous.status));
  const statusResponse = await a.browser('/status');
  assert.equal(statusResponse.status, 200, await statusResponse.clone().text());
  const status = await statusResponse.json();
  assert.equal(status.connection, connectionFor('instance-aaaa-1111')); assert.equal(status.storage, 'sqlite');
  assert.deepEqual(status.agents.map(x => [x.id, x.connected]), [['peter', false], ['hermes', false]]);
  // The install/run step is due once per agent and day while it has no live connection.
  const install = await (await a.browser('/agents/peter/install', {})).json();
  assert.equal(install.due, true); assert.ok(install.prompt.includes(`work-items-${status.connection}`));
  assert.deepEqual(await (await a.browser('/agents/peter/install', {})).json(), { due: false });
  // The chat could not be opened: the step is due again right away, not only tomorrow.
  assert.deepEqual(await (await a.browser('/agents/peter/install', { failed: true })).json(), { due: false });
  assert.equal((await (await a.browser('/agents/peter/install', {})).json()).due, true);
  // Enrollment: single-use code -> token -> MCP.
  const { code, prompt, endpoint, expiresAt } = await (await a.browser('/agents/hermes/enrollment', {})).json();
  assert.ok(prompt.includes(code) && prompt.includes(endpoint) && prompt.includes(new Date(expiresAt).toISOString()));
  const enrolledResponse = await a.machine('/enroll', { code });
  assert.equal(enrolledResponse.status, 200, await enrolledResponse.clone().text());
  const enrolled = await enrolledResponse.json();
  assert.equal(enrolled.connection, status.connection); assert.equal(enrolled.mcpUrl, a.origin + '/api/work-items/v1/mcp');
  assert.equal((await a.machine('/enroll', { code })).status, 401); // single use
  assert.equal((await (await a.browser('/status')).json()).agents.find(x => x.id === 'hermes').connected, true);
  const mcp = (web, message, token = enrolled.token) => web.machine('/mcp', message, { Authorization: `Bearer ${token}` });
  const init = await (await mcp(a, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
  assert.equal(init.result.serverInfo.name, `hayate-work-items-${status.connection}`);
  const list = await (await mcp(a, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(list.result.tools.map(x => x.name), PLUGIN_OPS);
  const call = await (await mcp(a, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_task', arguments: { title: 'From Hermes' } } })).json();
  assert.equal(call.result.isError, false, JSON.stringify(call));
  // The operator sees the same data through the same operations.
  const tasks = await (await a.browser('/ops/list_tasks', {})).json();
  assert.deepEqual(tasks.tasks.map(x => x.title), ['From Hermes']);
  // The token of WebUI A is refused at WebUI B; B has none of A's data.
  assert.equal((await mcp(b, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status, 401);
  assert.deepEqual((await (await b.browser('/ops/list_tasks', {})).json()).tasks, []);
  // ACL over HTTP (operator): default first, then explicit; the agent is restricted immediately.
  assert.equal((await (await a.browser('/projects/default/acl')).json()).default, true);
  const acl = await (await a.browser('/projects/default/acl', { entries: [{ principal: 'agents', permissions: ['read'] }] })).json();
  assert.equal(acl.default, false);
  const refused = await (await mcp(a, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'create_task', arguments: { title: 'Now refused' } } })).json();
  assert.equal(refused.result.isError, true); assert.equal(refused.result.structuredContent.error.code, 'forbidden');
  // Assignment push: an assignment to hermes becomes a delivery; the ack removes it.
  await (await a.browser('/projects/default/acl', { entries: [] })).json();
  const hermesRef = (await (await a.browser('/ops/list_assignable_users', {})).json()).users.find(u => u.name === 'Hermes').ref;
  assert.equal((await (await a.browser('/ops/create_task', { title: 'For Hermes', assignees: [hermesRef] })).json()).ok, true);
  const { deliveries } = await (await a.browser('/deliveries')).json();
  assert.deepEqual(deliveries.map(d => d.agentId), ['hermes']); assert.ok(deliveries[0].prompt.includes('For Hermes'));
  assert.equal((await a.browser('/deliveries', { delivered: deliveries[0].events.map(e => e.id) })).status, 200);
  assert.deepEqual((await (await a.browser('/deliveries')).json()).deliveries, []);
  const index=(await (await a.browser('/assignment-index')).json()).entries;
  const assignment=index.find(row=>row.event===deliveries[0].events[0].id);
  assert.equal(assignment.agent,'hermes');
  assert.equal(assignment.creationKey,await stableUuid(`wi-assign-${a.service.connection}-hermes-${assignment.event}`,'chat'));
  assert.equal(assignment.messageId,await stableUuid(`wi-assign-${a.service.connection}-hermes-${assignment.event}`,'message'));
});

test('machine routes refuse browser credentials; disabled service answers 503', async t => {
  const a = await webui(t, { id: 'instance-aaaa-1111', roster: () => [] });
  const withCookie = await a.machine('/enroll', { code: 'x'.repeat(32) }, { Cookie: 'session=ok', Origin: a.origin });
  assert.equal(withCookie.status, 403);
  const reserve = createServer(), origin = await listen(reserve); await new Promise(r => reserve.close(r));
  const off = await createDashboard({ origin, upstream: 'http://127.0.0.1:9', workItems: { service: undefined, stop() {} } });
  t.after(() => off.stop());
  assert.equal((await fetch(origin + '/api/work-items/v1/enroll', { method: 'POST', headers: { Connection: 'close', 'content-type': 'application/json' }, body: '{}' })).status, 503);
});

test('automatic setup uses the paired agent; no second code in the browser or chat, failed setup can retry', async t => {
  let rosterAvailable = true, attempts = 0, rejectAfterRedemption = true, code, grant;
  const a = await webui(t, { id: 'instance-auto-enrollment', roster: () => rosterAvailable ? [{ id: 'peter', name: 'Peter' }] : null,
    agentRequest: async ({ capability, input }, headers) => {
      attempts++;
      assert.equal(headers.cookie, 'session=ok'); assert.equal(headers['x-hayate-webui'], '1');
      assert.equal(capability, 'messages'); assert.equal(input.action, 'work-items-central'); assert.equal(input.operation, 'connect');
      assert.equal(input.endpoint, `${a.origin}/api/work-items/v1/enroll`);
      code = input.code;
      const redemption = await a.machine('/enroll', { code });
      assert.equal(redemption.status, 200);
      grant = await redemption.json();
      assert.equal(grant.connection, input.connection);
      assert.equal((await a.machine('/enroll', { code })).status, 401);
      if (rejectAfterRedemption) throw Error('local configuration write failed');
      return { connected: true, connection: grant.connection };
    } });
  assert.equal((await a.browser('/agents/foreign/connect', {})).status, 404);
  assert.equal((await a.browser('/agents/peter/connect', {})).status, 502);
  assert.equal((await a.machine('/enroll', { code })).status, 401);
  assert.equal(a.service.authenticate(grant.token), undefined);
  assert.equal((await (await a.browser('/status')).json()).agents[0].connected, false);
  rejectAfterRedemption = false;
  const [first, concurrent] = await Promise.all([a.browser('/agents/peter/connect', {}), a.browser('/agents/peter/connect', {})]);
  assert.equal(first.status, 200); assert.equal(concurrent.status, 200);
  assert.deepEqual(await first.json(), { connected: true, connection: a.service.connection });
  assert.deepEqual(await concurrent.json(), { connected: true, connection: a.service.connection });
  assert.deepEqual(a.service.authenticate(grant.token), { kind: 'agent', id: 'peter' });
  assert.equal((await a.browser('/agents/peter/connect', {})).status, 200);
  assert.equal(attempts, 2);
  rosterAvailable = false;
  assert.equal((await a.browser('/status')).status, 502);
  assert.deepEqual(a.service.authenticate(grant.token), { kind: 'agent', id: 'peter' });
});

test('dashboard sync: automatic setup without a chat; older agents are manual; assignments are pushed and acked', async () => {
  const calls = [], chats = [], acked = [];
  const answers = {
    '/api/work-items/v1/status': { connection: 'webui-0123456789abcdef', agents: [{ id: 'peter', connected: false, push: false }, { id: 'hermes', connected: false, push: false }, { id: 'pi', connected: true }] },
    '/api/work-items/v1/agents/hermes/connect': { connected: true, connection: 'webui-0123456789abcdef' },
    '/api/work-items/v1/deliveries': { deliveries: [{ agentId: 'pi', events: [{ id: 7 }, { id: 9 }], title: 'Work Items assignment', prompt: 'assigned' }] },
  };
  const request = async (url, body) => { calls.push(url); if (url.endsWith('/deliveries') && body) { acked.push(...body.delivered); return {}; } return answers[url]; };
  const result = await syncCentralWorkItems({ request, featuresOf: id => id === 'hermes' ? [CENTRAL_FEATURE] : [],
    openChat: async (agentId, chat) => chats.push([agentId, chat.text, chat.key]) });
  assert.deepEqual(result.connected, ['hermes']); assert.deepEqual(result.delivered, ['pi']);
  assert.ok(calls.includes('/api/work-items/v1/agents/hermes/connect'));
  assert.ok(!calls.some(path => path.includes('/peter/') || path.endsWith('/enrollment')));
  assert.deepEqual(chats.map(c => c.slice(0, 2)), [['pi', 'assigned']]);
  assert.deepEqual(acked, [7, 9]);
  // A failed push is not acknowledged, and transient roster errors can be retried.
  acked.length = 0;
  const failed = await syncCentralWorkItems({ request, openChat: async id => { if (id === 'pi') throw Error('offline'); } });
  await assert.rejects(syncCentralWorkItems({ request: async () => { throw Object.assign(Error('roster unavailable'), { status: 503 }); } }), { status: 503 });
  assert.deepEqual(acked, []); assert.ok(failed.failed.includes('pi'));
  // A failed roster (502) is retried by the next run, never taken as "no central service".
  await assert.rejects(syncCentralWorkItems({ request: async () => { throw Object.assign(Error('roster'), { status: 502 }); } }), /roster/);
  // No central service on this WebUI: nothing happens.
  assert.deepEqual(await syncCentralWorkItems({ request: async () => { throw Object.assign(Error('x'), { status: 404 }); } }), { available: false });
  // Stable UUIDs keep chat creation and message idempotent across retries.
  assert.equal(await stableUuid('k', 'chat'), await stableUuid('k', 'chat'));
  assert.notEqual(await stableUuid('k', 'chat'), await stableUuid('k', 'message'));
  // Exactly the pattern AgentLink enforces for stream-create idempotency keys and frame IDs (plugins agent-link/websocket-client.mjs).
  const AGENT_LINK_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  for (const key of ['k', 'wi-install-webui-0123456789abcdef-peter-2026-12-12', 'x'.repeat(500)])
    for (const salt of ['chat', 'message']) assert.match(await stableUuid(key, salt), AGENT_LINK_UUID);
});

test('connector (PI mcp.json, Hermes config.yaml) adds one MCP server per WebUI and checks the grant', async t => {
  const directory = await temp(t);
  const connection = connectionFor('instance-aaaa-1111'), other = connectionFor('instance-bbbb-2222');
  const token = 't'.repeat(43);
  const fetchImpl = async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({
    connection: JSON.parse(init.body).code.startsWith('a') ? connection : other, token, mcpUrl: new URL('/api/work-items/v1/mcp', url).href, expiresAt: 1 }) });
  const piFile = path.join(directory, 'mcp.json');
  await writeFile(piFile, JSON.stringify({ mcpServers: { existing: { command: 'x' } } }));
  const pi = centralWorkItemsConnector({ servers: jsonServers(piFile), fetchImpl });
  const endpoint = 'https://webui-a.example/api/work-items/v1/enroll';
  const done = await pi({ action: 'work-items-central', operation: 'connect', endpoint, code: 'a'.repeat(32), connection });
  assert.equal(done.server, `work-items-${connection}`);
  // Same agent, second WebUI: a second, separate entry.
  await pi({ operation: 'connect', endpoint: 'https://webui-b.example/api/work-items/v1/enroll', code: 'b'.repeat(32), connection: other });
  const config = JSON.parse(await readFile(piFile, 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['existing', `work-items-${connection}`, `work-items-${other}`]);
  assert.equal(config.mcpServers[`work-items-${connection}`].url, 'https://webui-a.example/api/work-items/v1/mcp');
  assert.equal(config.mcpServers[`work-items-${connection}`].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual((await pi({ operation: 'status' })).servers, [`work-items-${connection}`, `work-items-${other}`]);
  // A grant for another WebUI than the one named in the request is refused; plain http only on loopback; foreign MCP origin refused.
  await assert.rejects(pi({ operation: 'connect', endpoint, code: 'b'.repeat(32), connection }), /Invalid Work Items enrollment response/);
  await assert.rejects(pi({ operation: 'connect', endpoint: 'http://webui-a.example/api/work-items/v1/enroll', code: 'a'.repeat(32), connection }), /Invalid Work Items enrollment/);
  const evil = centralWorkItemsConnector({ servers: jsonServers(piFile), fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ connection, token, mcpUrl: 'https://evil.example/api/work-items/v1/mcp' }) }) });
  await assert.rejects(evil({ operation: 'connect', endpoint, code: 'a'.repeat(32), connection }), /Invalid Work Items enrollment response/);
  // Hermes: config.yaml keeps comments and other servers.
  const yamlFile = path.join(directory, 'config.yaml');
  await writeFile(yamlFile, '# my hermes\nmcp_servers:\n  other:\n    command: y\n');
  const hermes = centralWorkItemsConnector({ servers: yamlServers(yamlFile), fetchImpl });
  await hermes({ operation: 'connect', endpoint, code: 'a'.repeat(32), connection });
  const yaml = await readFile(yamlFile, 'utf8');
  assert.match(yaml, /# my hermes/); assert.match(yaml, /other:/); assert.ok(yaml.includes(`work-items-${connection}:`));
});

test('end to end: enrollment over the connector, then the real PI/Hermes MCP client lists and calls the central tools without restart', async t => {
  const roster = () => [{ id: 'pi', name: 'PI', agentType: 'pi' }, { id: 'hermes', name: 'Hermes', agentType: 'hermes' }];
  const a = await webui(t, { id: 'instance-e2e-1111', roster });
  const { connection } = await (await a.browser('/status')).json();
  const directory = await temp(t);
  // PI: mcp.json already in use by the running adapter (one other server that cannot connect is skipped, never fatal).
  const piFile = path.join(directory, 'mcp.json');
  await writeFile(piFile, JSON.stringify({ mcpServers: { broken: { url: 'http://127.0.0.1:9/mcp' } } }));
  const piTools = createMcpTools({ configFile: piFile, env: {}, lookup: async () => undefined });
  t.after(() => piTools.stop());
  assert.deepEqual((await piTools.list()).filter(x => x.server.startsWith('work-items-')), []);
  // The dashboard's AgentLink action, as the relay receives it: the connector redeems the code with the real fetch.
  const piEnrollment = await (await a.browser('/agents/pi/enrollment', {})).json();
  const piDone = await centralWorkItemsConnector({ servers: jsonServers(piFile) })({ action: 'work-items-central', operation: 'connect', ...piEnrollment });
  assert.equal(piDone.server, `work-items-${connection}`);
  // Activation: the same, already running tool set sees the new server on the next listing (no restart).
  const listed = (await piTools.list()).filter(x => x.server === piDone.server);
  assert.deepEqual(listed.map(x => x.tool).sort(), [...PLUGIN_OPS].sort());
  const created = await piTools.call(listed.find(x => x.tool === 'create_task').name, { title: 'Via PI MCP' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal((await (await a.browser('/status')).json()).agents.find(x => x.id === 'pi').connected, true);
  // Hermes: config.yaml of the profile home, read by the Hermes adapter's MCP tools.
  const home = path.join(directory, 'hermes');
  const hermesTools = createHermesMcpTools({ home, env: {} });
  t.after(() => hermesTools.stop());
  const hermesEnrollment = await (await a.browser('/agents/hermes/enrollment', {})).json();
  await centralWorkItemsConnector({ servers: yamlServers(path.join(home, 'config.yaml')) })({ operation: 'connect', ...hermesEnrollment });
  const hermesListed = (await hermesTools.list()).filter(x => x.server === `work-items-${connection}`);
  assert.deepEqual(hermesListed.map(x => x.tool).sort(), [...PLUGIN_OPS].sort());
  const tasks = await hermesTools.call(hermesListed.find(x => x.tool === 'list_tasks').name, {});
  assert.deepEqual(tasks.tasks.map(x => x.title), ['Via PI MCP']); // both agents work on the same WebUI's data
  const pi = (name,args)=>piTools.call(listed.find(x=>x.tool===name).name,args);
  const hermes = (name,args)=>hermesTools.call(hermesListed.find(x=>x.tool===name).name,args);
  for(const [lead,worker,controller,dev] of [[pi,hermes,'pi','hermes'],[hermes,pi,'hermes','pi']]) {
    const project=(await lead('create_project',{title:`Board ${controller}`})).project.ref;
    const configured=await (await a.browser('/ops/invoke_provider_action',{project,action:'board.configure',arguments:{version:0,goal:'Acceptance',controller,workers:[dev],limit:1,paused:false}})).json();
    assert.equal(configured.ok,true);
    await lead('invoke_provider_action',{project,action:'board.plan',arguments:{version:1,cards:[{key:'test',title:'Implement'}]}});
    const task=(await worker('list_tasks',{project})).tasks[0].ref;
    await worker('invoke_provider_action',{task,action:'internal.add_comment',arguments:{text:'Evidence'}});
    assert.equal((await worker('complete_task',{task})).task.nativeStatus,'review');
    await lead('invoke_provider_action',{task,action:'internal.add_comment',arguments:{text:'Verified'}});
    assert.equal((await lead('complete_task',{task})).task.completed,true);
  }
  const providers = await hermesTools.call(hermesListed.find(x => x.tool === 'list_providers').name, {});
  assert.equal(providers.ok, true);
});

test('Hayate install prompt: following its steps literally yields a working MCP server (Hayate MCP is the PI mcp.json client)', async t => {
  const a = await webui(t, { id: 'instance-hayate-1111', roster: () => [{ id: 'peter', name: 'Peter' }] });
  const { connection } = await (await a.browser('/status')).json();
  const { prompt } = await (await a.browser('/agents/peter/install', {})).json();
  // Everything the agent needs is in the text: endpoint and code (step 2), entry (step 3), confirmation request (step 4).
  const endpoint = /POST (\S+\/enroll)/.exec(prompt)[1], code = /\{"code": "([A-Za-z0-9_-]{32})"\}/.exec(prompt)[1];
  const name = JSON.parse(/named exactly ("[^"]+")/.exec(prompt)[1]);
  assert.equal(name, `work-items-${connection}`);
  const grant = await (await fetch(endpoint, { method: 'POST', headers: { Connection: 'close', 'content-type': 'application/json' }, body: JSON.stringify({ code }) })).json();
  const entry = JSON.parse(/^ {3}(\{"url".*\})$/m.exec(prompt)[1].replace('<token>', grant.token));
  assert.equal(entry.url, grant.mcpUrl);
  const confirm = JSON.parse(/, JSON (\{"jsonrpc".*\})$/m.exec(prompt)[1]);
  const confirmed = await (await fetch(entry.url, { method: 'POST', headers: { Connection: 'close', 'content-type': 'application/json', ...entry.headers }, body: JSON.stringify(confirm) })).json();
  assert.equal(confirmed.result.isError, false, JSON.stringify(confirmed));
  // Step 3 written into mcp.json; the MCP client Hayate's adapter uses then lists and calls the tools.
  const directory = await temp(t), file = path.join(directory, 'mcp.json');
  await writeFile(file, JSON.stringify({ mcpServers: { [name]: { ...entry, exposure: 'direct' } } }), { mode: 0o600 });
  const tools = createMcpTools({ configFile: file, env: {}, lookup: async () => undefined });
  t.after(() => tools.stop());
  const listed = (await tools.list()).filter(x => x.server === name);
  assert.deepEqual(listed.map(x => x.tool).sort(), [...PLUGIN_OPS].sort());
  const projects = await tools.call(listed.find(x => x.tool === 'list_projects').name, {});
  assert.deepEqual(projects.projects.map(p => p.id ?? p.ref).length > 0, true, JSON.stringify(projects));
});

test('Hermes relay announces work-items-central-v1 and routes the AgentLink action', async () => {
  const seen = [];
  const service = { async dispatch() { return { features: ['reactions-v1'] }; } };
  const wrapped = withMcpServerControls(service, { profile: 'p', env: { HERMES_HOME: '/nonexistent-hermes' }, workItemsCentral: async input => { seen.push(input.operation); return { ok: true }; } });
  assert.ok((await wrapped.dispatch('streams', { action: 'list' })).features.includes(CENTRAL_FEATURE));
  assert.deepEqual(await wrapped.dispatch('messages', { action: 'work-items-central', operation: 'status' }), { ok: true });
  await assert.rejects(wrapped.dispatch('streams', { action: 'work-items-central', operation: 'status' }), /Invalid Work Items operation/);
  assert.deepEqual(seen, ['status']);
});

test('a failed or malformed agent roster is not an empty roster: no agent is disconnected, no delivery from a stale roster', async t => {
  let answer = [{ id: 'hermes', name: 'Hermes', agentType: 'hermes' }];
  const a = await webui(t, { id: 'instance-aaaa-1111', roster: () => answer });
  const { code } = await (await a.browser('/agents/hermes/enrollment', {})).json();
  assert.equal((await a.machine('/enroll', { code })).status, 200);
  const hermesRef = (await (await a.browser('/ops/list_assignable_users', {})).json()).users.find(u => u.name === 'Hermes').ref;
  assert.equal((await (await a.browser('/ops/create_task', { title: 'For Hermes', assignees: [hermesRef] })).json()).ok, true);
  for (const failed of [{ status: 503, body: '{"error":"unavailable"}' }, { status: 200, body: 'not json' }, { status: 200, body: '{"agents":null}' }, { status: 401, body: '{}' }]) {
    answer = failed;
    for (const route of ['/status', '/deliveries']) {
      const response = await a.browser(route);
      assert.equal(response.status, 502, `${failed.status} ${failed.body} ${route}: ${await response.clone().text()}`);
    }
    // The stored roster is untouched: hermes is still connected with its grant and its pending assignment.
    assert.equal(a.service.agent('hermes').connected, true);
    assert.equal(a.service.pending('hermes').length, 1);
  }
  // A VALID empty roster is a real change: the agent left this operator and is disconnected.
  answer = [];
  const empty = await (await a.browser('/status')).json();
  assert.deepEqual(empty.agents, []); assert.equal(a.service.agent('hermes')?.connected ?? false, false);
});

test('assignment deliveries have a per-event identity: ack loss, a new assignment and a restart re-send the same delivery once', async t => {
  const directory = await temp(t);
  let service = createWorkItemsService({ storage: await openStorage('sqlite', { directory }), instanceId: 'instance-aaaa-1111' });
  const roster = [{ id: 'hermes', name: 'Hermes', features: ['work-items-central-v1'] }];
  service.syncAgents(roster); service.issueGrant('hermes');
  const ref = await userRef(service, 'Hermes');
  const deliveries = async svc => { const { createWorkItemsHttp } = await import('../server/work-items/http.mjs');
    const handle = createWorkItemsHttp({ service: svc, operator: async () => roster, origin: 'https://w.example/' });
    let out; const res = { writeHead() {}, setHeader() {}, end: body => { out = JSON.parse(body); } };
    await handle({ method: 'GET', url: '/api/work-items/v1/deliveries', headers: { origin: 'https://w.example', 'x-hayate-webui': '1', cookie: 'x' } }, res, new URL('https://w.example/api/work-items/v1/deliveries'));
    return out.deliveries ?? assert.fail(JSON.stringify(out)); };
  // The (interactive) client keys each chat by connection, agent and its event ids, exactly as dashboard/public/work-items-central.js does.
  const sent = new Map(); // chat key -> how often the agent got it (AgentLink dedupes by key; transport acceptance is not an ack)
  const push = list => { for (const d of list) { const key = `wi-assign-${service.connection}-${d.agentId}-${d.events.map(e => e.id).join('.')}`; sent.set(key, (sent.get(key) ?? 0) + 1); } return list; };
  await service.tool(operator, 'create_task', { title: 'First', assignees: [ref] });
  const first = push(await deliveries(service));
  assert.deepEqual(first.map(d => d.events.map(e => e.task.title)), [['First']]);
  // Ack lost; meanwhile a second assignment arrives. The first delivery keeps its identity; the new one is separate.
  await service.tool(operator, 'create_task', { title: 'Second', assignees: [ref] });
  const second = push(await deliveries(service));
  assert.deepEqual(second.map(d => d.events.map(e => e.task.title)), [['First'], ['Second']]);
  assert.equal(second[0].events[0].id, first[0].events[0].id);
  // Restart (new service over the same SQLite file): identities are stable.
  service.close?.();
  service = createWorkItemsService({ storage: await openStorage('sqlite', { directory }), instanceId: 'instance-aaaa-1111' });
  service.syncAgents(roster);
  const third = push(await deliveries(service));
  assert.deepEqual(third.map(d => d.events[0].id), second.map(d => d.events[0].id));
  // Every assignment maps to exactly ONE chat key, however often it was re-sent before its ack.
  assert.equal(sent.size, 2);
  for (const d of third) for (const e of d.events) service.ack(e.id);
  assert.deepEqual(await deliveries(service), []);
});

test('agent backend contract (plugins work-items/central.mjs): describe reports the caller account; its own open assignments are listable over MCP', async t => {
  const a = await webui(t, { id: 'instance-aaaa-1111', roster: () => [{ id: 'hermes', name: 'Hermes' }, { id: 'peter', name: 'Peter' }] });
  const enroll = async id => (await (await a.machine('/enroll', { code: (await (await a.browser(`/agents/${id}/enrollment`, {})).json().then(x => x.code)) })).json());
  const hermes = await enroll('hermes'), peter = await enroll('peter');
  const call = async (token, name, args) => (await (await a.machine('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { Authorization: `Bearer ${token}` })).json()).result.structuredContent;
  const caps = await call(hermes.token, 'describe_capabilities', { connection: hermes.connection });
  assert.equal(caps.ok, true, JSON.stringify(caps)); assert.equal(caps.account, 'agent:hermes');
  assert.equal((await call(peter.token, 'describe_capabilities', {})).account, 'agent:peter');
  const self = `user.${hermes.connection}.${Buffer.from(caps.account).toString('base64url')}`;
  const users = (await (await a.browser('/ops/list_assignable_users', {})).json()).users;
  assert.ok(users.some(u => u.ref === self), JSON.stringify(users));
  await a.browser('/ops/create_task', { title: 'Mine', assignees: [self] });
  await a.browser('/ops/create_task', { title: 'Peter only', assignees: [users.find(u => u.name === 'Peter').ref] });
  const mine = await call(hermes.token, 'list_tasks', { connection: hermes.connection, completed: false, assignee: self });
  assert.deepEqual(mine.tasks.map(x => [x.title, x.author]), [['Mine', 'operator']]);
});
