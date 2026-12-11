// Tooltips of controls (tooltip.js); the mock is the dock test's. panels are switched by SYMBOLS (no visible words), a panel that is switched off takes NO room, the choice is
// per chat, the left list folds, finished runs and the orders of an agent are reached from the dock.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const dash = 'Here:\n\n```openui\nroot = Stack([Metric("Open", 3)])\n```';
const records = [
  { id: 'turn', source: 'turn', state: 'active', goal: 'Now', updatedAt: 9, hiddenTasks: 0, tasks: [{ id: 'a', label: 'bash: ls', state: 'running' }] },
  { id: 'old1', source: 'subagent', state: 'returned', goal: 'Older one', updatedAt: 3, hiddenTasks: 0, tasks: [] },
  { id: 'old2', source: 'subagent', state: 'returned', goal: 'Older two', updatedAt: 2, hiddenTasks: 0, tasks: [] },
  { id: 'old3', source: 'subagent', state: 'returned', goal: 'Older three', updatedAt: 1, hiddenTasks: 0, tasks: [] },
  { id: 'old4', source: 'subagent', state: 'returned', goal: 'Older four', updatedAt: 0, hiddenTasks: 0, tasks: [] },
];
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
    if (capability === 'streams') {
      if (input?.action === 'orders') return out({ orders: [] });
      return out({ streams: [{ id: 's1', title: 'Chat eins', projectId: null }, { id: 's2', title: 'Chat zwei', projectId: null }, { id: 's3', title: 'Chat drei', projectId: null }], features: ['work-list-v1', 'orders-list-v1', 'background-jobs-v1'] });
    }
    if (input.action === 'work') return out({ records: input.streamId === 's3' ? [] : records, total: records.length });
    if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hi', timestamp: 1000 }, { id: 'm2', role: 'assistant', text: input.streamId === 's1' ? dash : 'plain', timestamp: 2000 }], before: null, historyTruncated: false });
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
const box = locator => locator.first().boundingBox();
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, bypassCSP: true });   // only so the test can place a control in the corner by inline style
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  const open = name => page.getByRole('button', { name, exact: true }).first().click();
  const dock = page.locator('.panel-dock'), column = page.locator('.workspace-chat-column'), split = page.locator('.workspace-split');
  const symbol = label => dock.getByRole('button', { name: label });
  const panel = page.locator('.work-panel'), stage = page.locator('.dashboard-stage');

  await open('Chat zwei'); await page.locator('.work-panel').waitFor({ state: 'visible', timeout: 8000 }); await dock.waitFor({ state: 'visible' });
  const tip = page.locator('.app-tooltip');
  const agents = dock.locator('button').first();
  const label = await agents.getAttribute('aria-label'); assert.ok(label, 'the symbol has a name');
  assert.equal(await tip.isVisible(), false, 'nothing shown before hovering');
  // Hover: the tooltip names the control, comes quickly, uses the title text, and the native title is held back meanwhile.
  await agents.hover();
  await tip.waitFor({ state: 'visible', timeout: 1500 });
  
  const shownText = (await tip.textContent()).trim(); assert.ok(shownText.length > 3, 'it says something');
  assert.equal(await agents.getAttribute('title'), null, 'no second, native tooltip while ours is shown');
  assert.equal(await agents.getAttribute('aria-describedby'), 'app-tooltip');
  const inside = await page.evaluate(() => { const t = document.querySelector('.app-tooltip').getBoundingClientRect(); return t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight; });
  assert.ok(inside, 'it stays inside the window (the dock is at the right edge)');
  const overlap = await page.evaluate(() => { const t = document.querySelector('.app-tooltip').getBoundingClientRect(), b = document.querySelector('.panel-dock button').getBoundingClientRect(); return !(t.bottom <= b.top || t.top >= b.bottom || t.right <= b.left || t.left >= b.right); });
  assert.equal(overlap, false, 'it does not cover the control it explains');
  // Leaving: gone, and the title is back (for anything that reads it).
  await page.mouse.move(5, 5);
  await tip.waitFor({ state: 'hidden', timeout: 1500 });
  assert.equal(await agents.getAttribute('title'), shownText, 'the title is restored');
  // A quick pass over a control shows nothing (no flicker).
  await agents.hover(); await page.mouse.move(5, 5); await page.waitForTimeout(600);
  assert.equal(await tip.isVisible(), false, 'a quick pass does not open it');
  // Keyboard: focus shows it as well, Escape closes it.
  await page.keyboard.press('Tab'); for (let i = 0; i < 60 && await page.evaluate(() => document.activeElement?.closest('.panel-dock') === null); i++) await page.keyboard.press('Tab');
  await tip.waitFor({ state: 'visible', timeout: 1500 });
  await page.keyboard.press('Escape'); await tip.waitFor({ state: 'hidden', timeout: 1500 });
  // A press hides it (so it never stays over what the click opened).
  await agents.hover(); await tip.waitFor({ state: 'visible', timeout: 1500 }); await page.mouse.down(); await tip.waitFor({ state: 'hidden', timeout: 1500 }); await page.mouse.up();
  // At the very edge (right and bottom corner) it still stays inside the window and flips above the control.
  await page.evaluate(() => { const edge = document.createElement('button'); edge.id = 'edge'; edge.title = 'A long explanation that is wider than the little button at the corner of the window'; edge.textContent = 'x'; edge.setAttribute('style', 'position:fixed;right:0;bottom:0;width:24px;height:24px;z-index:5'); document.body.append(edge); });
  await page.locator('#edge').hover(); await tip.waitFor({ state: 'visible', timeout: 1500 });
  const corner = await page.evaluate(() => { const t = document.querySelector('.app-tooltip').getBoundingClientRect(), b = document.querySelector('#edge').getBoundingClientRect(); return { inside: t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight, above: t.bottom <= b.top }; });
  assert.ok(await page.evaluate(() => { const b = document.querySelector('#edge').getBoundingClientRect(); return innerWidth - b.right < 2 && innerHeight - b.bottom < 2; }), 'the test control really sits in the corner');
  assert.deepEqual(corner, { inside: true, above: true }, 'at the corner it is clamped and flips above');
  assert.deepEqual(errors, []);
  console.log('Tooltips: quick on hover and focus, from the title, inside the window, never over the control, gone on leave/Escape/press.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
