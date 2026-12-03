// Operator orders in the Agents panel: an open order shows what the agent is doing with it now, and - for agents that announce
// `order-control-v1` - Start / Stop buttons for exactly the actions the agent offers. A click sends ONE command and nothing else.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const legacy = process.argv.includes('--legacy');
let orders = [
  { id: 'order-held', source: 'main', state: 'open', goal: '???', updatedAt: 3, hiddenTasks: 0, tasks: [], runtime: 'angehalten (Rückfrage offen)', orderId: 'held', actions: ['start'], question: 'Soll ich fortfahren?' },
  { id: 'order-run', source: 'main', state: 'open', goal: 'Teste es', updatedAt: 2, hiddenTasks: 0, tasks: [{ id: 's', label: 'Test', state: 'running' }], runtime: 'läuft', orderId: 'run', actions: ['stop'] },
];
// The case of a real chat: the turn is over (state "returned") but the order waits; its last step is still "running".
const waiting = { id: 'run-w', source: 'turn', state: 'returned', goal: 'Waiting task', updatedAt: 1, hiddenTasks: 0, tasks: [{ id: 'w1', label: 'plugin_task_continuation: waiting', state: 'running' }], runtime: 'wartet', orderId: 'wait', actions: ['stop', 'done'] };
orders.push(waiting);
const commands = []; let slowOrder = 0;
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
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'AgentOS chat', projectId: null }], features: legacy ? ['work-list-v1'] : ['work-list-v1', 'order-control-v1'] });
  if (input.action === 'work') return out({ records: orders, total: orders.length });
  if (input.action === 'order') {
   commands.push([input.streamId, input.orderId, input.op]);
   if (slowOrder) await new Promise(r => setTimeout(r, slowOrder));
   orders = orders.map(o => o.orderId === input.orderId ? { ...o, runtime: input.op === 'start' ? 'aktiv' : 'gestoppt', actions: [input.op === 'start' ? 'stop' : 'start'] } : o);
   return out({ accepted: true });
  }
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
 const held = page.locator('.work-card[data-work-id="order-held"]'), run = page.locator('.work-card[data-work-id="order-run"]');
 await held.waitFor();
 assert.equal(await held.locator('.work-card-runtime').textContent(), 'angehalten (Rückfrage offen)', 'a held order says why, even without steps');
 assert.equal(await run.locator('.work-card-runtime').textContent(), 'läuft');
 assert.equal(await held.locator('.work-card-question').textContent(), 'Soll ich fortfahren?', 'the open question is on the card');
 assert.equal(await run.locator('.work-card-question').count(), 0, 'no question, no box');
 if (legacy) {
  assert.equal(await page.locator('[data-order-action]').count(), 0, 'without order-control-v1 there are no buttons');
  assert.deepEqual(errors, []); console.log('order controls legacy ok');
 } else {
  const waitCard = page.locator('.work-card[data-work-id="run-w"]');
 assert.equal(await waitCard.getAttribute('data-state'), 'open', 'a waiting order is open, not "finished"');
 assert.equal(await waitCard.locator('.work-card-state').textContent(), 'open');
 assert.equal(await page.locator('.work-panel-heading').filter({ hasText: 'Recently finished' }).count(), 0, 'it is not listed as finished');
 assert.equal(await waitCard.locator('.work-task').first().getAttribute('data-state'), 'running', 'with a stop on offer the order really runs: its step keeps the spinner');
 assert.deepEqual(await waitCard.locator('[data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Stop work', 'Close order']);
 // Icons, not buttons with words: no visible text, one symbol each, a tooltip that names the action and says what it does.
 for (const button of await waitCard.locator('[data-order-action]').all()) {
  assert.equal(((await button.textContent()) ?? '').trim(), '', 'no visible words on an order control');
  assert.equal(await button.locator('svg').count(), 1, 'one symbol');
  assert.match(await button.getAttribute('title'), /^(Stop work|Close order|Start): /, 'the tooltip names the action and says what it does');
 }
 assert.ok(await waitCard.locator('[data-order-action]').first().evaluate(n => parseFloat(getComputedStyle(n).height) <= 26), 'card controls are small quiet buttons');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 assert.deepEqual(await held.locator('[data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Start'], 'only the action the agent offers');
  assert.deepEqual(await run.locator('[data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Stop work']);
  await held.getByRole('button', { name: 'Start' }).click();
  await page.locator('.work-card[data-work-id="order-held"] .work-card-runtime', { hasText: 'aktiv' }).waitFor({ timeout: 9000 });
  assert.deepEqual(commands, [['s1', 'held', 'start']], 'exactly one start command for that order');
  assert.equal(await page.getByRole('dialog').count(), 0, 'a button click does not open the run detail');
  await run.getByRole('button', { name: 'Stop work' }).click();
  await page.locator('.work-card[data-work-id="order-run"] .work-card-runtime', { hasText: 'gestoppt' }).waitFor({ timeout: 9000 });
  assert.deepEqual(commands.at(-1), ['s1', 'run', 'stop']); assert.equal(commands.length, 2);
  assert.deepEqual(await page.locator('.work-card[data-work-id="order-run"] [data-order-action]').evaluateAll(b => b.map(n => n.getAttribute('aria-label'))), ['Start'], 'a stopped order can be started again');
  // A slow command: polls re-render the card meanwhile, but the buttons stay disabled (no second command) and the note survives.
  slowOrder = 6000; const sent = commands.length;
  await page.locator('.work-card[data-work-id="order-run"]').getByRole('button', { name: 'Start' }).click();
  await page.waitForTimeout(4500);   // at least one poll (every 4s) rebuilt the card
  assert.equal(await page.locator('.work-card[data-work-id="order-run"] [data-order-action]').evaluateAll(b => b.every(n => n.disabled)), true, 'still disabled while the command is pending');
  await page.locator('.work-card[data-work-id="order-run"] [data-order-action]').first().click({ force: true }).catch(() => {});
  await page.locator('.work-card[data-work-id="order-run"] .work-card-action-note', { hasText: 'Starting' }).waitFor({ timeout: 9000 });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.work-card[data-work-id="order-run"] .work-card-action-note').count(), 1, 'the note survives the re-poll');
  assert.equal(commands.length, sent + 1, 'exactly one command despite re-renders and a second click');
  assert.deepEqual(errors, []); console.log('order controls ok');
 }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
