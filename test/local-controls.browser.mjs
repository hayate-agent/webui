// The dashboard's OWN agent (Peter) has the same controls as a relayed agent, decided only by what it announces: Stop on the running-turn card,
// the Orders view with start / stop / close, and the model picker. An agent that announces none of it gets none of it.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const mode = process.argv[2] ?? 'full';
const caps = mode === 'full' ? { 'local-work-v1': 1, 'local-turn-control-v1': 1, 'local-orders-v1': 1, 'local-order-control-v1': 1, 'local-model-v1': 1 } : { 'local-work-v1': 1 };
const calls = [];
const running = { id: 'turn', source: 'turn', state: 'active', goal: 'Run the tests', updatedAt: 5, hiddenTasks: 0, tasks: [{ id: 'b', label: 'bash: npm test', state: 'running' }] };
const order = { id: 'order:o-1', source: 'order', state: 'open', goal: 'Watch the build', updatedAt: 4, hiddenTasks: 0, orderId: 'o-1', actions: ['stop', 'done'], tasks: [] };
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = (value, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
 const url = new URL(req.url, 'http://x');
 let raw = ''; if (req.method === 'POST') for await (const chunk of req) raw += chunk;
 if (req.method === 'POST') calls.push(`${url.pathname} ${raw}`);
 if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (url.pathname === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], revision: 0 });
 if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true, ...caps });
 if (url.pathname === '/api/workspace/agents') return out({ agents: [] });
 if (url.pathname === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }] });
 if (url.pathname === '/api/workspace/streams/c1/work') return out({ records: [running, order], total: 2 });
 if (url.pathname === '/api/workspace/orders') return out({ orders: [{ streamId: 'c1', streamTitle: 'Peter chat', orderId: 'o-1', goal: 'Watch the build', updatedAt: 4, actions: ['stop', 'done'] }], total: 1 });
 if (url.pathname === '/api/workspace/streams/c1/models') return out({ models: [{ ref: 'p/fast', reasoning: ['low', 'high'] }, { ref: 'p/slow', reasoning: ['low', 'medium'] }], current: { model: 'p/fast', thinking: 'low' } });
 if (url.pathname === '/api/workspace/streams/c1/model') return out({ accepted: true, current: { model: 'p/slow', thinking: 'low' } });
 if (url.pathname === '/api/workspace/streams/c1/stop' || url.pathname === '/api/workspace/streams/c1/orders/o-1') return out({ stopped: true, accepted: true });
 if (url.pathname === '/api/workspace/streams/c1') return out({ id: 'c1', title: 'Peter chat', usage: { model: 'p/fast', thinkingLevel: 'low' }, messages: [{ id: 'm1', role: 'user', text: 'hello', at: 1000 }], activity: null });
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
 await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
 const panel = page.locator('.work-panel'); await panel.waitFor({ state: 'visible', timeout: 8000 });
 const interrupt = panel.getByRole('button', { name: 'Interrupt', exact: true }), stopWork = panel.getByRole('button', { name: 'Stop work', exact: true });
 const picker = page.locator('[data-model-picker]');
 if (mode !== 'full') {
  assert.equal(await interrupt.count(), 0, 'no stop without the capability'); assert.equal(await stopWork.count(), 0, 'no order control without it');
  assert.equal(await picker.count(), 0, 'no model picker without it');
  assert.equal(await page.getByRole('button', { name: 'Stop PI', exact: true }).isVisible(), false, 'no composer Stop without the capability');
  await page.locator('.workspace-agent-header').getByRole('button', { name: /for agent/ }).first().click();
  assert.equal(await page.getByRole('menuitem', { name: /Orders/ }).count(), 0, 'no Orders entry without it');
  assert.deepEqual(errors, []); console.log('Local controls: nothing announced, nothing offered.'); process.exit(0);
 }
 // Stop on the running turn: the own route, no relay.
 await interrupt.click();
 await page.waitForFunction(() => true); await page.waitForTimeout(200);
 assert.ok(calls.some(call => call.startsWith('/api/workspace/streams/c1/stop')), `stop went over the own route: ${calls}`);
 // The composer has its own Stop on the dashboard's own agent too (it used to be hidden there), through the same route.
 calls.length = 0;
 const composerStop = page.getByRole('button', { name: 'Stop PI', exact: true });
 assert.equal(await composerStop.isVisible(), true, 'Stop is in the composer of the own agent');
 await composerStop.click(); await page.waitForTimeout(300);
 assert.ok(calls.some(call => call.startsWith('/api/workspace/streams/c1/stop')), `the composer Stop used the own route: ${calls}`);
 assert.equal(calls.some(call => call.includes('/messages')), false, 'Stop is never sent as a message');
 // Order control: stop work on the order card, confirm-free for stop.
 await stopWork.click(); await page.waitForTimeout(200);
 assert.ok(calls.some(call => call.startsWith('/api/workspace/streams/c1/orders/o-1') && call.includes('"op":"stop"')), `order stop: ${calls}`);
 // Model picker in the chat header.
 await picker.waitFor({ state: 'visible', timeout: 4000 }); await picker.click();
 await page.getByRole('option', { name: /p\/slow/ }).click(); await page.waitForTimeout(300);
 assert.ok(calls.some(call => call.startsWith('/api/workspace/streams/c1/model') && call.includes('p/slow')), `model choice: ${calls}`);
 await page.keyboard.press('Escape');
 // Orders view of this agent.
 await page.locator('.workspace-agent-header').getByRole('button', { name: /for agent/ }).first().click();
 await page.getByRole('menuitem', { name: /Orders/ }).click();
 const dialog = page.getByRole('dialog', { name: /Orders/ }); await dialog.waitFor({ state: 'visible', timeout: 4000 });
 await dialog.getByText('Watch the build').waitFor({ timeout: 4000 });
 await dialog.getByRole('button', { name: 'Close order', exact: true }).click();
 const confirm = page.getByRole('dialog', { name: 'Close order' }); await confirm.waitFor({ state: 'visible', timeout: 4000 }); await confirm.getByRole('button', { name: 'Close order', exact: true }).click(); await page.waitForTimeout(300);
 assert.ok(calls.some(call => call.startsWith('/api/workspace/streams/c1/orders/o-1') && call.includes('"op":"done"')), `order close: ${calls}`);
 assert.deepEqual(errors, []); console.log('Local controls: Stop, order control, Orders view and model picker on the own dashboard.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
