// Tasks keeps AgentOS and external MCP tasks available without falling back to legacy chat Orders.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const legacy = process.argv.includes('--legacy');
let orders = [
  { id: 'order-a', source: 'main', state: 'open', goal: 'Mail the report', updatedAt: 3, hiddenTasks: 0, tasks: [], runtime: 'läuft', orderId: 'a', actions: ['stop', 'done'] },
];
let all = [
  { streamId: 's1', streamTitle: 'AgentOS chat', orderId: 'a', goal: 'Mail the report', runtime: 'läuft', actions: ['stop', 'done'], updatedAt: 3 },
  { streamId: 's2', streamTitle: 'Other chat', orderId: 'b', goal: 'Clean the disk', runtime: 'angehalten (Rückfrage offen)', actions: ['start', 'done'], question: 'Darf ich /tmp leeren?', updatedAt: 2 },
];
const commands = [], externalStops = [], policyChanges = []; let orderReads = 0, agentOsFails = false;
const identities = [{ id: 'a'.repeat(64), client: 'codex-cli', subject: 'agent-a', tools: null }, { id: 'b'.repeat(64), client: 'codex-cli', subject: 'agent-b', tools: [] }];
let agentOsTask = { id: 'agentos-1', title: 'Workspace livecheck', assignee: 'Moist', status: 'awaiting_acceptance', result: '47', createdAt: '2026-01-01' };
const external = { id: 'mcp-1', client: 'codex-cli', title: 'Summarize the report', status: 'running' };
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'orders') { orderReads++; return out({ orders: all, total: all.length }); }
  if (capability === 'streams' && input.action === 'external-mcp-orders') return out(input.id === external.id ? { ...external, progress: 'Three files read' } : { orders: [external] });
  if (capability === 'messages' && input.action === 'stop-external-mcp-order') { externalStops.push(input.id); external.status = 'cancelled'; return out(external); }
  if (capability === 'streams' && input.action === 'agentos-tasks') {
   if (agentOsFails) { res.statusCode = 502; return out({ error: 'x' }); }
   return out({ orders: [agentOsTask] });
  }
  if (capability === 'streams' && input.action === 'external-mcp-tools') return out({ identities });
  if (capability === 'messages' && input.action === 'set-external-mcp-tools') { policyChanges.push([input.id, input.tools]); identities.find(row => row.id === input.id).tools = input.tools; return out({ id: input.id, tools: input.tools }); }
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'AgentOS chat', projectId: null }, { id: 's2', title: 'Other chat', projectId: null }], features: legacy ? ['work-list-v1', 'order-control-v1', 'orders-list-v1'] : ['work-list-v1', 'order-control-v1', 'orders-list-v1', 'background-jobs-v1', 'external-mcp-orders-v1', 'external-mcp-tools-v1', 'agentos-tasks-v1'] });
  if (input.action === 'work') return out({ records: input.streamId === 's1' ? orders : [], total: input.streamId === 's1' ? orders.length : 0 });
  if (input.action === 'order') {
   commands.push([input.streamId, input.orderId, input.op]);
   return out({ accepted: true });
  }
  if (input.action === 'read') return out({ id: input.streamId, title: input.streamId === 's2' ? 'Other chat' : 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
  return out({});
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'AgentOS chat', exact: true }).first().click();
 assert.equal(await page.locator('.work-card[data-work-id="order-a"]').count(), 0);
 // The dedicated view.
 await page.getByRole('button', { name: /Settings for agent Hayate|Actions for agent Hayate/ }).click();
 if (legacy) {
  assert.equal(await page.getByRole('menuitem', { name: 'Orders…', exact: true }).count(), 0, 'an old Orders capability does not restore the Orders entry');
  assert.equal(await page.getByRole('menuitem', { name: 'Jobs…', exact: true }).count(), 0, 'no Jobs entry is advertised by the old backend');
  assert.equal(await page.getByRole('menuitem', { name: 'External MCP orders…', exact: true }).count(), 0);
  assert.equal(await page.getByRole('menuitem', { name: 'MCP tool access…' }).count(), 0);
  assert.deepEqual(errors, []); console.log('orders view legacy ok');
 } else {
  assert.equal(await page.getByRole('menuitem', { name: 'Jobs…', exact: true }).count(), 0, 'Jobs are not a popup');
  await page.getByRole('menuitem', { name: 'Tasks…', exact: true }).click();
  const view = page.getByRole('dialog', { name: 'Tasks · Hayate' }); await view.waitFor();
  const items = view.locator('.orders-item'); await items.first().waitFor();
  assert.equal(await items.count(), 2, 'only MCP and AgentOS are in the Tasks list');
  assert.equal(await view.locator('[data-order-id="a"], [data-order-id="b"]').count(), 0);
  const task = view.locator('[data-order-id="agentos-1"]');
  assert.match(await task.innerText(), /AgentOS\s+Assignee: Moist\s+Awaiting acceptance\s+Result: 47/);
  assert.equal(await task.getByRole('button').count(), 0, 'read-only task');
  agentOsTask = { ...agentOsTask, status: 'done' };
  await task.getByText('Completed', { exact: true }).waitFor({ timeout: 12000 });
  assert.equal(orderReads, 0, 'Tasks does not query the legacy chat Orders endpoint');
  assert.deepEqual(commands, []);
  // Preserve partial-failure coverage for a source still used by Tasks.
  agentOsFails = true; await page.waitForTimeout(5600);
  await view.getByText('Some orders could not be loaded.').waitFor();
  assert.equal(await view.getByRole('status').filter({ hasText: 'Some orders could not be loaded.' }).count(), 1, 'unavailable part is announced as role=status');
  const mcp = view.locator('.orders-item[data-order-id="mcp-1"]');
  await mcp.getByText('MCP', { exact: true }).waitFor();
  await mcp.getByText('Details', { exact: true }).focus(); await page.keyboard.press('Enter');
  await mcp.getByText('Three files read').waitFor();
  assert.equal(await mcp.locator('.orders-result').first().evaluate(n => getComputedStyle(n).overflowY === 'visible'), true, 'MCP detail text is not a scroll container (no tabindex needed); the summary opens by keyboard');
  await mcp.getByRole('button', { name: 'Stop work' }).click();
  const cancel = page.getByRole('alertdialog', { name: 'Stop order' }).or(page.getByRole('dialog', { name: 'Stop order', exact: true }));
  await cancel.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.deepEqual(externalStops, []);
  await mcp.getByRole('button', { name: 'Stop work' }).click();
  await cancel.getByRole('button', { name: 'Stop order', exact: true }).click();
  await mcp.locator('.orders-runtime').getByText('Cancelled', { exact: true }).waitFor();
  assert.deepEqual(externalStops, ['mcp-1']);
  assert.equal(await mcp.getByRole('button', { name: 'Stop work' }).count(), 0);
  external.releasedResult = 'The report lists three modules, verified against the package manifests.';
  await mcp.getByText('Details', { exact: true }).click();
  await mcp.getByText('Details', { exact: true }).click();
  await mcp.getByText(/Returned to requester:.*The report lists three modules/s).waitFor();
  assert.equal(await mcp.getByRole('button', { name: 'Release summary' }).count(), 0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Settings for agent Hayate|Actions for agent Hayate/ }).click();
  await page.getByRole('menuitem', { name: 'MCP tool access…' }).click();
  const access = page.getByRole('dialog', { name: 'MCP tool access · Hayate' });
  await access.getByLabel('External identity').selectOption(identities[1].id);
  await access.getByLabel('Tool names', { exact: false }).fill('read, grep');
  await access.getByRole('button', { name: 'Save tool access' }).click();
  await access.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(policyChanges, [[identities[1].id, ['read', 'grep']]]);
  assert.equal(identities[0].tools, null, 'the other identity is unchanged');
  assert.deepEqual(errors, []); console.log('orders view ok');
 }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
