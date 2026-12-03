// The operator can END a Hayate agent's orders from the agent view (Finish on the order card, with a confirmation) and from a
// dedicated Orders view of the agent (all open orders of all chats; Start / Stop / Finish; open the chat). `--legacy`: no feature, no entry.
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
const commands = []; let ordersFail = false, slow = 0;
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
  if (capability === 'streams' && input.action === 'orders') { if (ordersFail) { res.statusCode = 502; return out({ error: 'x' }); } return out({ orders: all, total: all.length }); }
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'AgentOS chat', projectId: null }, { id: 's2', title: 'Other chat', projectId: null }], features: legacy ? ['work-list-v1', 'order-control-v1'] : ['work-list-v1', 'order-control-v1', 'orders-list-v1'] });
  if (input.action === 'work') return out({ records: input.streamId === 's1' ? orders : [], total: input.streamId === 's1' ? orders.length : 0 });
  if (input.action === 'order') {
   commands.push([input.streamId, input.orderId, input.op]);
   if (slow) await new Promise(r => setTimeout(r, slow));
   if (input.op === 'done') { all = all.filter(o => o.orderId !== input.orderId); orders = orders.filter(o => o.orderId !== input.orderId); }
   else all = all.map(o => o.orderId === input.orderId ? { ...o, runtime: input.op === 'start' ? 'aktiv' : 'gestoppt', actions: [input.op === 'start' ? 'stop' : 'start', 'done'] } : o);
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
 await page.locator('.work-panel').waitFor({ state: 'visible', timeout: 8000 });
 const card = page.locator('.work-card[data-work-id="order-a"]'); await card.waitFor();
 // 1. From the agent view: Finish asks first; cancelling sends nothing; confirming sends ONE `done`.
 assert.deepEqual(await card.locator('[data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Stop work', 'Close order']);
 await card.getByRole('button', { name: 'Close order' }).click();
 const ask = page.getByRole('dialog', { name: 'Close order' }); await ask.waitFor();
 await ask.getByRole('button', { name: 'Cancel', exact: true }).click(); await ask.waitFor({ state: 'hidden' });
 assert.deepEqual(commands, [], 'cancelling sends nothing');
 await card.getByRole('button', { name: 'Close order' }).click(); await ask.waitFor();
 await ask.getByRole('button', { name: 'Close order', exact: true }).click();
 for (let i = 0; i < 60 && !commands.length; i++) await page.waitForTimeout(100);
 assert.deepEqual(commands, [['s1', 'a', 'done']], 'exactly one done command for that order');
 // 2. The dedicated view.
 await page.getByRole('button', { name: /Settings for agent Hayate|Actions for agent Hayate/ }).click();
 if (legacy) {
  assert.equal(await page.getByRole('menuitem', { name: 'Orders…', exact: true }).count(), 0, 'without orders-list-v1 there is no Orders entry');
  assert.deepEqual(errors, []); console.log('orders view legacy ok');
 } else {
  all = [{ streamId: 's1', streamTitle: 'AgentOS chat', orderId: 'a', goal: 'Mail the report', runtime: 'läuft', actions: ['stop', 'done'], updatedAt: 3 }, { streamId: 's2', streamTitle: 'Other chat', orderId: 'b', goal: 'Clean the disk', runtime: 'gestoppt', actions: ['start', 'done'], question: 'Darf ich /tmp leeren?', updatedAt: 2 }];
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Settings for agent Hayate|Actions for agent Hayate/ }).click();
  await page.getByRole('menuitem', { name: 'Orders…', exact: true }).click();
  const view = page.getByRole('dialog', { name: 'Orders · Hayate' }); await view.waitFor();
  const items = view.locator('.orders-item'); await items.first().waitFor();
  assert.equal(await items.count(), 2, 'open orders of ALL chats, not only the open one');
  assert.equal(await view.locator('.orders-item[data-order-id="b"] .orders-question').textContent(), 'Darf ich /tmp leeren?', 'the open question is in the Orders view');
 assert.equal(await view.locator('.orders-item[data-order-id="a"] .orders-question').count(), 0);
 assert.deepEqual(await view.locator('.orders-item[data-order-id="b"] [data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Start', 'Close order']);
  commands.length = 0;
  slow = 1500;
  await view.locator('.orders-item[data-order-id="b"]').getByRole('button', { name: 'Start' }).click();
  await view.locator('.orders-item[data-order-id="b"] [data-order-action]').first().click({ force: true, timeout: 800 }).catch(() => {});
  for (let i = 0; i < 60 && !commands.length; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(400);
  assert.deepEqual(commands, [['s2', 'b', 'start']], 'one command to the chat the order belongs to, despite a second click while it was pending');
  slow = 0;
  await view.locator('.orders-item[data-order-id="b"] .orders-runtime', { hasText: 'aktiv' }).waitFor({ timeout: 9000 });
  // Finish from here: confirmation first.
  await view.locator('.orders-item[data-order-id="b"]').getByRole('button', { name: 'Close order' }).click();
  const ask2 = page.getByRole('dialog', { name: 'Close order' }); await ask2.waitFor();
  await ask2.getByRole('button', { name: 'Cancel', exact: true }).click(); await ask2.waitFor({ state: 'hidden' });
  assert.equal(commands.length, 1, 'cancelled: no command');
  await view.locator('.orders-item[data-order-id="b"]').getByRole('button', { name: 'Close order' }).click(); await ask2.waitFor();
  await ask2.getByRole('button', { name: 'Close order', exact: true }).click();
  await view.locator('.orders-item[data-order-id="b"]').waitFor({ state: 'detached', timeout: 9000 });
  assert.deepEqual(commands.at(-1), ['s2', 'b', 'done']); assert.equal(commands.length, 2);
  // An agent that does not answer: the view says so instead of "No open orders".
  ordersFail = true; await page.waitForTimeout(5600);
  assert.match(await view.locator('.orders-empty').textContent(), /No answer from the agent/, 'a failed read is not shown as an empty list');
  assert.deepEqual(errors, []); console.log('orders view ok');
 }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
