// The Agents panel: the card of the running turn has "Stop" (agents that announce turn-control-v1, and legacy PI gateways via their abort route).
// Finished runs and subagent runs get none; a click sends exactly ONE stop for that chat.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const mode = process.argv[2] ?? 'neutral';   // neutral | pi | none
const features = { neutral: ['work-list-v1', 'turn-control-v1', 'order-control-v1'], pi: ['work-list-v1', 'pi-host-v1'], none: ['work-list-v1'] }[mode];
let records = [
  { id: 'turn', source: 'turn', state: 'active', goal: 'Mach es', updatedAt: 9, hiddenTasks: 0, tasks: [{ id: 'a', label: 'bash: ls', state: 'running' }] },
  { id: 'order-live', source: 'main', state: 'active', goal: 'Order', updatedAt: 8, hiddenTasks: 0, tasks: [], orderId: 'o1', actions: ['stop', 'done'] },
  { id: 'sub', source: 'subagent', state: 'active', goal: 'Hilfe', updatedAt: 8, hiddenTasks: 0, tasks: [] },
  { id: 'run-old', source: 'turn', state: 'returned', goal: 'Alt', updatedAt: 1, hiddenTasks: 0, tasks: [] },
];
const stops = [];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], revision: 0 });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Arbeits-Chat', projectId: null }], features });
  if (input.action === 'work') return out({ records, total: records.length });
  if (input.action === 'stop' || input.route?.endsWith('/abort')) { stops.push(input.action === 'stop' ? ['stop', input.streamId] : ['abort', input.route]); records = records.map(r => r.id === 'turn' ? { ...r, state: 'interrupted' } : r); return out({ accepted: true }); }
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: true, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
 await page.getByRole('button', { name: 'Arbeits-Chat', exact: true }).first().click();
 await page.locator('.work-panel').waitFor({ state: 'visible', timeout: 8000 });
 await page.locator('.work-card[data-work-id="turn"]').waitFor();
 const buttons = page.locator('.work-panel [data-turn-action="stop"]');
 if (mode === 'none') { assert.equal(await buttons.count(), 0, 'an agent that cannot stop turns offers no Stop'); }
 else {
  assert.equal(await buttons.count(), 1, 'exactly one Interrupt: the running turn (a running order has its own Stop work)');
 // Interrupt looks like every other control of a card: the same component (icon, same size, same class), no words.
 const stop = buttons.first(), sibling = page.locator('.work-card [data-order-action]').first();
 assert.equal(((await stop.textContent()) ?? '').trim(), '', 'Interrupt is an icon');
 assert.equal(await stop.getAttribute('aria-label'), 'Interrupt'); assert.match(await stop.getAttribute('title'), /^Interrupt: /);
 assert.equal(await stop.locator('svg').count(), 1);
 if (mode === 'neutral') {
  assert.ok(await sibling.count() > 0, 'an order control stands beside it to compare with');
  const [a, b] = await Promise.all([stop, sibling].map(button => button.evaluate(node => { const box = node.getBoundingClientRect(); return { cls: [...node.classList].sort().join(' '), w: Math.round(box.width), h: Math.round(box.height), radius: getComputedStyle(node).borderRadius, border: getComputedStyle(node).borderTopWidth }; })));
  assert.deepEqual(a, b, 'Interrupt and Stop work / Close order look the same');
 }
  assert.equal(await page.locator('.work-card[data-work-id="order-live"] [data-turn-action]').count(), 0, 'an order card with its own Stop work gets no second stop button');
  assert.equal(await page.locator('.work-card[data-work-id="turn"] [data-turn-action="stop"]').count(), 1);
  assert.equal(await page.locator('.work-card[data-work-id="sub"] [data-turn-action="stop"]').count(), 0, 'no Stop on a subagent run');
  assert.equal(await page.locator('.work-card[data-work-id="run-old"] [data-turn-action="stop"]').count(), 0, 'no Stop on a finished run');
  await buttons.click();
  assert.equal(await page.locator('.workspace-dialog').count(), 0, 'the click on Stop does not also open the run details');
  await page.waitForFunction(() => !document.querySelector('.work-panel [data-turn-action="stop"]'), null, { timeout: 8000 });
  assert.equal(stops.length, 1, 'one click, one stop');
  assert.deepEqual(stops[0], mode === 'neutral' ? ['stop', 's1'] : ['abort', '/api/pi/sessions/s1/abort']);
 }
 assert.deepEqual(errors, []); console.log('card stop', mode, 'ok');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
