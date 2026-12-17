// The openui dashboard of a chat is primary: it sits ABOVE the chat as one dashboard, a newer block UPDATES it in place
// (instead of a second dashboard in the history), the pager walks through earlier versions, and in the history an openui
// block is only a chip. Same on the dashboard's own agent (Peter) and on a relayed agent (PI host / Hayate agents).
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const block = n => `Status ${n}:\n\n\`\`\`openui\nroot = Stack([Metric("Open tickets", ${n}), Tag("late", "destructive")])\n\`\`\`\n\nDone ${n}.`;
const queryBlock = 'Tickets:\n\n```openui\nroot = Stack([Metric("Tickets total", data.total)])\ndata = Query("mcp__itops__itops_tickets", {}, {total: 0})\n```\n';
const messages = [];
const push = (id, role, text) => messages.push({ id, role, text, at: 1000 + messages.length });
push('u0', 'user', 'Show me tickets'); push('a0', 'assistant', 'No dashboard yet, just words.');
for (const n of [1, 2, 3]) { push('u' + n, 'user', 'again ' + n); push('a' + n, 'assistant', block(n)); }
const toolRequests = []; const sse = new Set(); const live = { text: undefined };
const conversation = () => ({ id: 'c1', title: 'Peter chat', projectId: null, messages: [...messages], activity: live.text ? { text: live.text, tools: {} } : null, completed: 0, read: 0 });
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true });
 if (req.url === '/api/workspace/agents') return out({ agents: [] });
 if (req.url === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }], settings: {} });
 if (req.url.startsWith('/api/workspace/dashboard-tools')) {
  let raw = ''; for await (const chunk of req) raw += chunk; toolRequests.push(req.method + ' ' + req.url);
  const input = req.method === 'GET' ? JSON.parse(new URL(req.url, 'http://x').searchParams.get('input')) : JSON.parse(raw);
  return out(input.op === 'list' ? { tools: [{ name: 'mcp__itops__itops_tickets', kind: 'read' }] } : { result: { total: 77 } });
 }
 if (req.url.startsWith('/api/workspace/streams/c1')) return out(conversation());
 if (req.url.includes('events')) {
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); sse.add(res); res.on('close', () => sse.delete(res)); return;
 }
 res.writeHead(404); res.end('{}');
});
const announce = () => { for (const res of sse) res.write('data: ' + JSON.stringify({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: Date.now(), completed: 0, read: 0, activity: null }], settings: {}, conversation: conversation() }) + '\n\n'); };
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = [];
 page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
 const stage = page.locator('.dashboard-stage');
 await stage.locator('.openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
 assert.equal(await stage.locator('[data-metric="Open tickets"]').textContent(), '3', 'the NEWEST dashboard is shown');
 assert.match(await stage.locator('.dashboard-stage-position').textContent(), /Version 3 of 3/);
 const geometry = () => page.evaluate(() => { const r = selector => { const box = document.querySelector(selector).getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height }; }; return { stage: r('.dashboard-stage'), chat: r('.workspace-content'), composer: r('.ui-composer-host') }; });
 // Wide screen: the chat stands NEXT to the dashboard (never underneath it, never overlapped), the composer stays with the chat.
 let box = await geometry();
 assert.ok(box.stage.right <= box.chat.left + 1, `the chat is beside the dashboard ${JSON.stringify(box)}`);
 assert.ok(box.chat.height > 300, `the chat keeps a usable height ${box.chat.height}`);
 assert.ok(box.composer.left >= box.stage.right - 1, 'the composer belongs to the chat column');
 // The title and other controls may wrap, but the version label stays on the arrows’ row.
 for (const width of [1180, 320]) {
  await page.setViewportSize({ width, height: 820 });
  const position = await stage.locator('.dashboard-stage-position').boundingBox();
  for (const name of ['Previous dashboard version', 'Next dashboard version']) {
   const arrow = await stage.getByRole('button', { name }).locator('svg[aria-hidden=true]').boundingBox();
   assert.ok(Math.abs((arrow.y + arrow.height / 2) - (position.y + position.height / 2)) <= 1, `${width}px: ${name} is centered on the version label`);
  }
 }
 // Narrow screen: not enough room for two columns, the dashboard sits above the chat.
 await page.setViewportSize({ width: 760, height: 820 }); await page.waitForTimeout(200);
 box = await geometry();
 assert.ok(box.stage.bottom <= box.chat.top + 1, `narrow: the dashboard is above the chat ${JSON.stringify(box)}`);
 assert.ok(box.chat.height > 120, `narrow: the chat keeps some height ${box.chat.height}`);
 await page.setViewportSize({ width: 1180, height: 820 });
 // In the chat an openui block is only a chip: no second/third dashboard, no program text.
 await page.locator('.workspace-content .dashboard-chip').first().waitFor();
 assert.equal(await page.locator('.workspace-content .openui-block').count(), 0, 'no dashboards in the history');
 assert.equal(await page.locator('.workspace-content .bui-code-block', { hasText: 'root = Stack' }).count(), 0, 'no program code in the history');
 assert.equal(await page.locator('.workspace-content .dashboard-chip').count(), 3);
 // Pager: back to an earlier version and forward again; "Latest" jumps to the newest.
 await stage.getByRole('button', { name: 'Previous dashboard version' }).click();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '2');
 await stage.getByRole('button', { name: 'Previous dashboard version' }).click();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '1');
 assert.equal(await stage.getByRole('button', { name: 'Previous dashboard version' }).isDisabled(), true, 'cannot go before the first version');
 await stage.getByRole('button', { name: 'Next dashboard version' }).click();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '2');
 // A chip in the history brings its version back.
 await page.locator('.workspace-content .dashboard-chip').nth(2).getByRole('button', { name: 'Show dashboard' }).click();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '3');
 // A NEW block from the agent updates the dashboard in place: still one dashboard, now version 5 (the Query block is 5).
 push('u4', 'user', 'update'); push('a4', 'assistant', block(4)); announce();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '4', undefined, { timeout: 10000 });
 assert.match(await stage.locator('.dashboard-stage-position').textContent(), /Version 4 of 4/);
 assert.equal(await page.locator('.openui-block').count(), 1, 'one live dashboard, not one per message');
 // Someone looking at an old version is NOT thrown off it by a new one; "Latest · new" tells them.
 await stage.getByRole('button', { name: 'Previous dashboard version' }).click();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '3');
 push('u5', 'user', 'tickets?'); push('a5', 'assistant', queryBlock); announce();
 await stage.getByRole('button', { name: /Latest · new/ }).waitFor({ timeout: 10000 });
 assert.equal(await stage.locator('[data-metric="Open tickets"]').textContent(), '3', 'reading an old version is not interrupted');
 await stage.getByRole('button', { name: /Latest/ }).click();
 await page.getByText('77', { exact: true }).first().waitFor({ timeout: 10000 });
 assert.ok(toolRequests.some(entry => entry.startsWith('GET ') && entry.includes('mcp__itops__itops_tickets')), 'the dashboard reads the tools of its agent');
 // The same dashboard delivered again (an unrelated message arrives) is left running: same element, no re-mount.
 await page.evaluate(() => { document.querySelector('.dashboard-stage .openui-block').dataset.keep = 'yes'; });
 // Energy: nothing in the stage (bar, pager, icon, dashboard) is written again when its versions did not change.
 await page.evaluate(() => { window.stageChanges = []; window.stageWatch = new MutationObserver(list => { for (const record of list) if (!record.target.closest?.('.openui-block') && !record.target.parentElement?.closest('.openui-block')) window.stageChanges.push(`${record.type}:${record.target.className}:${record.attributeName ?? ''}`); }); window.stageWatch.observe(document.querySelector('.dashboard-stage'), { subtree: true, childList: true, attributes: true, characterData: true }); });
 push('u6', 'user', 'thanks'); push('a6', 'assistant', 'You are welcome.'); announce();
 await page.waitForFunction(() => document.body.textContent.includes('You are welcome.'), undefined, { timeout: 10000 });
 assert.deepEqual(await page.evaluate(() => { window.stageWatch.disconnect(); return window.stageChanges; }), [], 'the stage around an unchanged dashboard is not written again');
 assert.equal(await page.evaluate(() => document.querySelector('.dashboard-stage .openui-block')?.dataset.keep), 'yes', 'an unchanged dashboard is not rebuilt');
 // A block that is still being written does not count until its closing fence is there (never a half program);
 // then the dashboard updates before the answer is even finished.
 live.text = 'Working on it\n\n```openui\nroot = Stack([Metric("Open tickets", 9'; announce();
 await page.waitForTimeout(800);
 assert.equal(await stage.locator('[data-metric="Tickets total"]').textContent({ timeout: 5000 }), '77', 'a half-written block does not replace the current dashboard');
 // A shorter closing line does not close a longer fence: still half written.
 live.text = 'Working\n\n````openui\nroot = Stack([Metric("Open tickets", 8)])\n```\n'; announce();
 await page.waitForTimeout(800);
 assert.equal(await stage.locator('[data-metric="Tickets total"]').textContent({ timeout: 5000 }), '77', 'a shorter fence does not close the block');
 live.text = 'Working on it\n\n```openui\nroot = Stack([Metric("Open tickets", 9)])\n```\n\nstill writing'; announce();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage [data-metric="Open tickets"]')?.textContent === '9', undefined, { timeout: 10000 });
 live.text = undefined; announce();
 // The dashboard header uses the dock symbol, not a visible text button.
 const header = stage.locator('.dashboard-stage-bar');
 const dock = page.locator('.panel-dock');
 const collapse = header.getByRole('button', { name: 'Collapse dashboard' });
 assert.equal(await collapse.textContent(), '');
 assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
 assert.equal(await collapse.locator('svg[data-icon="dashboard"]').count(), 1);
 await collapse.focus();
 await page.keyboard.press('Enter');
 assert.equal(await stage.locator('.openui-block').count(), 0, 'hidden dashboard is not mounted');
 assert.equal(await stage.locator('.dashboard-stage-bar button[aria-expanded]').getAttribute('aria-expanded'), 'false');
 await dock.getByRole('button', { name: 'Show the dashboard' }).click();
 await stage.locator('.openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
 // Maximise: the dashboard fills the screen but for a frame; the frame is clickable and brings the chat back. Escape does the same.
 await page.setViewportSize({ width: 1180, height: 820 });
 const maximize = stage.getByRole('button', { name: 'Maximize dashboard' });
 assert.equal(await maximize.evaluate(node => node.textContent), '', 'an icon, no visible words');
 const areas = () => page.evaluate(() => { const box = document.querySelector('.dashboard-stage').getBoundingClientRect(); return { left: box.left, top: box.top, right: innerWidth - box.right, bottom: innerHeight - box.bottom, frames: document.querySelectorAll('[data-stage-frame]').length, maximized: document.querySelector('.dashboard-stage').classList.contains('is-maximized') }; });
 await maximize.click();
 let maxed = await areas();
 assert.equal(maxed.maximized, true); assert.equal(maxed.frames, 1);
 for (const side of ['left', 'top', 'right', 'bottom']) assert.ok(maxed[side] >= 8 && maxed[side] <= 40, `a small frame stays on the ${side}: ${JSON.stringify(maxed)}`);
 assert.ok(await page.evaluate(() => { const box = document.querySelector('.dashboard-stage').getBoundingClientRect(); return box.width > innerWidth - 90 && box.height > innerHeight - 90; }), 'it fills the screen');
 assert.equal(await page.evaluate(() => { const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2); return Boolean(top?.closest('.dashboard-stage')); }), true, 'the dashboard is on top');
 assert.equal(await page.evaluate(() => document.elementFromPoint(4, 4)?.hasAttribute('data-stage-frame')), true, 'the frame is what a click at the edge hits');
 await page.mouse.click(4, 4);
 maxed = await areas(); assert.equal(maxed.maximized, false, 'a click on the frame goes back'); assert.equal(maxed.frames, 0);
 await maximize.click(); assert.equal((await areas()).maximized, true);
 await page.keyboard.press('Escape'); assert.equal((await areas()).maximized, false, 'Escape goes back');
 await maximize.click(); await stage.getByRole('button', { name: 'Restore dashboard size' }).click(); assert.equal((await areas()).frames, 0, 'the same icon restores');
 await maximize.click(); await page.evaluate(() => document.querySelector('.panel-dock [data-dock="dashboard"]').click());   // (not reachable by hand: the dashboard covers the dock)
 assert.equal((await areas()).frames, 0, 'hiding the dashboard also removes the frame');
 await page.locator('.panel-dock').getByRole('button', { name: 'Show the dashboard' }).click();
 // Maximised and then the chat has no dashboard any more: the frame goes with it (nothing is left covering the screen).
 await maximize.click(); assert.equal((await areas()).frames, 1);
 messages.length = 0; push('q0', 'user', 'hi'); push('q1', 'assistant', 'plain again'); announce();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage')?.hidden === true, undefined, { timeout: 10000 });
 assert.equal(await page.locator('[data-stage-frame]').count(), 0, 'no frame without a dashboard');
 for (const n of [1, 2, 3]) { push('u' + n, 'user', 'again ' + n); push('a' + n, 'assistant', block(n)); } announce();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage')?.hidden === false, undefined, { timeout: 10000 });
 assert.equal((await areas()).maximized, false, 'a dashboard that comes back starts small');
 // A chat without any openui block has no stage.
 messages.length = 0; push('p0', 'user', 'hi'); push('p1', 'assistant', 'plain'); announce();
 await page.waitForFunction(() => document.querySelector('.dashboard-stage')?.hidden === true, undefined, { timeout: 10000 });
 assert.deepEqual(errors, []);
 console.log('Dashboard stage: newest dashboard on top, updated in place, pager, chips in the history.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); for (const res of sse) res.end(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
