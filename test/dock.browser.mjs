// The dock at the right edge: panels are switched by SYMBOLS (no visible words), a panel that is switched off takes NO room, the choice is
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
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  const open = name => page.getByRole('button', { name, exact: true }).first().click();
  const dock = page.locator('.panel-dock'), column = page.locator('.workspace-chat-column'), split = page.locator('.workspace-split');
  const symbol = label => dock.getByRole('button', { name: label });
  const panel = page.locator('.work-panel'), stage = page.locator('.dashboard-stage');

  // Idle chats that support work still offer the Agents panel.
  await open('Chat drei');
  await panel.getByText('No active chat turn', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await symbol(/^Hide the Agents panel/).isVisible(), true);
  assert.equal(await symbol(/^Finished runs/).count(), 0);
  const edge = await box(split);

  // Work only: the dock appears with the Agents symbol, no words on it.
  await open('Chat zwei'); await panel.waitFor({ state: 'visible', timeout: 8000 });
  await symbol(/^Finished runs/).waitFor({ state: 'visible' });
  const buttons = await dock.locator('button').all();
  assert.ok(buttons.length >= 2, 'agents + finished runs');
  for (const button of buttons) {
    assert.equal(((await button.textContent()) ?? '').trim(), '', 'a symbol has no visible text');
    assert.ok(await button.getAttribute('aria-label'), 'but a name for screen readers');
    assert.ok(await button.getAttribute('title'), 'and a tooltip');
    assert.equal(await button.locator('svg').count(), 1, 'one symbol');
  }
  const dockBox = await box(dock); assert.ok(dockBox.width <= 48, `a narrow strip (${dockBox.width}px)`);
  assert.ok(Math.abs(dockBox.x + dockBox.width - (edge.x + edge.width)) <= 2, 'the dock sits at the right edge');
  const withPanel = await box(column);

  // Switch the Agents panel off: it takes NO room, the chat gets the width back, only the symbol is left.
  await symbol(/^Hide the Agents panel/).click();
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await panel.isVisible(), false);
  const without = await box(column);
  assert.ok(without.width > withPanel.width + 200, `the chat got the width back (${withPanel.width} -> ${without.width})`);
  assert.ok(Math.abs(without.x + without.width + dockBox.width - (edge.x + edge.width)) <= 14, `only the dock is left beside the chat (${without.x + without.width})`);
  assert.equal(await page.locator('.work-panel-tab, .dashboard-stage-tab').count(), 0, 'no text tab any more');
  assert.equal(await symbol(/^Show the Agents panel/).getAttribute('aria-pressed'), 'false');

  // Per chat: another chat has its own default; the choice comes back with chat two, also after a reload.
  await open('Chat eins'); await stage.waitFor({ state: 'visible', timeout: 8000 }); await panel.waitFor({ state: 'visible', timeout: 8000 });
  await open('Chat zwei'); await page.waitForTimeout(500);
  assert.equal(await panel.isVisible(), false, 'chat two stays switched off');
  await page.reload(); await open('Chat zwei'); await dock.waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await panel.isVisible(), false, 'remembered after a reload');
  await symbol(/^Show the Agents panel/).click(); await panel.waitFor({ state: 'visible' });

  // The Finished runs shortcut expands Past runs in Agents without a popup.
  await symbol(/^Finished runs/).click();
  await panel.getByText('Older four', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('dialog').count(), 0);
  // Spacing: the cards inside the fold are evenly spaced (not glued together, not stretched apart).
  const cards = await panel.locator('.work-panel-accordion[open] > .work-card').evaluateAll(list => list.map(node => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; }));
  assert.ok(cards.length >= 2, 'the fold shows several cards');
  for (let index = 1; index < cards.length; index++) { const gap = cards[index].top - cards[index - 1].bottom; assert.ok(gap >= 4 && gap <= 12, `cards in Past runs are 4-12px apart, got ${gap}`); }

  // The dock is the navigation: Agents, Jobs and Crons are symbols there; no tab bar in the panel, no popup, no legacy Tasks fallback.
  assert.equal(await panel.locator('.work-panel-tabs').count(), 0, 'no tab bar in the panel');
  assert.equal(await dock.getByRole('button', { name: 'Tasks', exact: true }).count(), 0);
  // The Work Items due-task settings live in the dock too and open as a dialog (the form itself reports a missing plugin).
  assert.equal(await symbol('Fällige Aufgaben / Due tasks').count(), 1);
  await symbol('Show Jobs').click();
  assert.equal(await symbol('Hide Jobs').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('dialog').count(), 0);
  await panel.getByText('No jobs', { exact: true }).waitFor({ state: 'visible' });   // empty sections are not rendered

  // Dashboard chat: the dashboard symbol, the chat symbol; switching the dashboard off gives the chat the whole width and the chat is never lost.
  await open('Chat eins'); await stage.waitFor({ state: 'visible' });
  const both = await box(column);
  await symbol('Hide the chat').click(); await column.waitFor({ state: 'hidden' });
  assert.ok((await box(stage)).width > both.width + 100, 'the dashboard is wider without the chat');
  await symbol('Hide the dashboard').click(); await stage.waitFor({ state: 'hidden' });
  assert.equal(await column.isVisible(), true, 'the chat comes back when the dashboard goes: never an empty screen');
  assert.equal(await symbol('Show the dashboard').count(), 1, 'one symbol brings the dashboard back');
  assert.equal(await dock.getByRole('button', { name: /chat/i }).count(), 0, 'no chat switch while no dashboard is shown');
  await symbol('Show the dashboard').click(); await stage.waitFor({ state: 'visible' });

  // The left list: a symbol too, folding it gives its width to the content.
  const side = page.locator('.side-toggle').first();
  assert.equal(((await side.textContent()) ?? '').trim(), '', 'the left switch is a symbol');
  const aside = page.locator('aside').first(), before = await box(page.locator('.workspace-screen'));
  await side.click(); await aside.waitFor({ state: 'hidden' });
  assert.ok((await box(page.locator('.workspace-screen'))).width > before.width + 200, 'the content uses the freed width');
  assert.ok((await box(page.locator('.workspace-screen'))).x <= 1, 'and starts at the left edge');
  await page.reload(); await page.locator('.side-toggle').first().waitFor();
  assert.equal(await page.locator('aside').first().isVisible(), false, 'the folded list is remembered after a reload');
  await page.locator('.side-toggle').first().click(); await page.locator('aside').first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('No external services or browser-side keys').count(), 0, 'the footer of the left list has no filler text');

  // A middle-sized window: the default never squeezes the chat (dashboard + chat + panel do not fit: the panel starts folded, its symbol stays).
  await page.evaluate(() => localStorage.clear()); await page.setViewportSize({ width: 1100, height: 900 }); await page.reload(); await open('Chat eins');
  await stage.waitFor({ state: 'visible', timeout: 8000 }); await dock.waitFor({ state: 'visible' }); await page.waitForTimeout(600);
  assert.ok((await box(column)).width >= 330, `the chat keeps its room beside the dashboard (${(await box(column)).width}px)`);
  assert.equal(await panel.isVisible(), false, 'the Agents panel starts folded here');
  assert.equal(await symbol(/^Show the Agents panel/).count(), 1, 'and can be shown from the dock');
  assert.ok(await page.locator('.ui-composer-toolbar').first().evaluate(e => e.scrollWidth <= e.clientWidth + 1), 'the composer toolbar does not overflow');

  // An explicit choice beats the default: unfolded by the operator, it stays unfolded here (and the dock still shows the right state).
  await symbol(/^Show the Agents panel/).click(); await panel.waitFor({ state: 'visible' });
  await open('Chat zwei'); await open('Chat eins'); await stage.waitFor({ state: 'visible' }); await page.waitForTimeout(500);
  assert.equal(await panel.isVisible(), true, 'the operator\'s choice is kept');
  assert.equal(await symbol(/^Hide the Agents panel/).count(), 1, 'and the dock agrees');

  // Tablet and phone: the SAME symbols in one slim row above the chat; a panel that is switched off leaves no bar behind.
  const shown = locator => locator.evaluate(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== 'hidden'; });
  for (const width of [900, 600]) {
    await page.setViewportSize({ width, height: 800 }); await page.waitForTimeout(400);
    if (width <= 760) await page.locator('.nav-toggle:visible').first().click();
    await open('Chat eins'); await page.waitForTimeout(500);
    assert.equal(await shown(dock), true, `${width}px: the dock symbols are shown`);
    const names = await dock.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
    assert.ok(names.some(name => /Agents panel/.test(name)) && names.some(name => /dashboard/.test(name)), `${width}px: the same symbols ${JSON.stringify(names)}`);
    const rect = await dock.getByRole('button').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return { x: r.x, y: Math.round(r.y), w: r.width, h: r.height }; }));
    assert.ok(new Set(rect.map(item => item.y)).size === 1 && rect.every(item => item.w >= 32 && item.h >= 32), `${width}px: one row of touchable symbols ${JSON.stringify(rect)}`);
    assert.equal(((await dock.textContent()) ?? '').trim(), '', `${width}px: symbols only`);
    // Switch the Agents panel off through its symbol: nothing of it stays (no folded bar), and the symbol brings it back.
    if (await panel.isVisible()) await symbol(/^Hide the Agents panel/).click();
    await page.waitForTimeout(200);
    assert.equal(await panel.isVisible(), false, `${width}px: the folded panel leaves no bar`);
    assert.equal(await page.locator('.work-panel-bar').first().isVisible(), false, `${width}px: not even its bar`);
    await symbol(/^Show the Agents panel/).click(); await panel.waitFor({ state: 'visible' });
    assert.equal(await symbol(/^Hide the Agents panel/).count(), 1, `${width}px: and the symbol agrees`);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, `-${width}.png`) });
    // The message pinned at the top is not shown below the wide layout.
    const pinned = await page.evaluate(() => { const element = document.querySelector('.pinned-message'); element.hidden = false; const display = getComputedStyle(element).display; element.hidden = true; return display; });
    assert.equal(pinned, 'none', `${width}px: no pinned message`);
  }
  await page.setViewportSize({ width: 900, height: 800 }); await page.waitForTimeout(300);
  const tabletSide = page.locator('.side-toggle').first();
  assert.equal(await shown(tabletSide), true, 'tablet: the left list can be folded');
  await tabletSide.click(); await page.locator('aside').first().waitFor({ state: 'hidden' });
  assert.equal(await page.locator('aside').first().isVisible(), false, 'tablet: the left list is gone when folded');
  await tabletSide.click(); await page.locator('aside').first().waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 600, height: 800 }); await page.waitForTimeout(300);
  assert.equal(await shown(page.locator('.side-toggle').first()), false, 'no side switch on a phone: it keeps its drawer');
  await page.setViewportSize({ width: 1600, height: 900 }); await page.waitForTimeout(300);
  const widePinned = await page.evaluate(() => { const element = document.querySelector('.pinned-message'); element.hidden = false; const display = getComputedStyle(element).display; element.hidden = true; return display; });
  assert.notEqual(widePinned, 'none', 'wide: the pinned message stays');
  assert.deepEqual(errors, []);
  await page.route('**/api/work-items/v1/status',route=>route.fulfill({json:{machineSync:true,connection:'test',alerts:[{id:'legacy',title:'Private',reason:'Legacy diagnostics'}],decisions:[{id:'ask',question:'Test decision'}]}}));
  const status = page.waitForResponse(response => response.url().endsWith('/api/work-items/v1/status'));
  await page.reload();
  await open('Chat drei');
  await (await status).finished();
  await page.locator('[data-dock="due-tasks"]').waitFor();
  assert.equal(await page.locator('[data-dock="project-board"]').count(), 0);
  assert.equal(await page.getByText(/Legacy diagnostics|Test decision/).count(),0);
  console.log('Dock: symbols only, no room for what is off, per chat, finished runs and orders reachable, left list folds.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
