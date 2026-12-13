import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { applyLocal, DEFAULTS } from '../dashboard/public/preferences.js';

// Chat order per agent (sort icon: latest activity, oldest activity, newest, oldest, custom by drag and drop) and the dormant area
// ("Ruhend / Dormant": chats without activity for the agent's interval; interval per agent plus a central default).
// Everything is stored in the server-side preferences, so a second browser (another device) sees the same.
const H = 3600 * 1000, NOW = Date.now();
let prefs = { ...DEFAULTS, hidden: [], pinned: [] }; const saves = [];
const chats = [
 { id: 'c1', title: 'Alpha', createdAt: NOW - 100 * H, updatedAt: NOW - 1 * H },
 { id: 'c2', title: 'Bravo', createdAt: NOW - 90 * H, updatedAt: NOW - 3 * H },
 { id: 'c3', title: 'Charlie', createdAt: NOW - 80 * H, updatedAt: NOW - 5 * H },
 { id: 'c4', title: 'Delta', createdAt: NOW - 200 * H, updatedAt: NOW - 30 * H }, // dormant at 24 h
 { id: 'c5', title: 'Echo', createdAt: NOW - 300 * H, updatedAt: NOW - 60 * H },  // dormant at 24 h
].map(chat => ({ ...chat, projectId: null }));
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') {
  if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; const patch = JSON.parse(raw); saves.push(patch); prefs = { ...applyLocal(prefs, patch), revision: prefs.revision + 1 }; }
  return out(prefs);
 }
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }, { id: 'p', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/') && req.url.endsWith('/request')) {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: req.url.includes('/h/') ? [{ id: 'folder', title: 'A project with a title that wraps', parentId: null }] : [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: req.url.includes('/h/') ? chats : [
   { id: 'q1', title: 'Quiet PI chat', projectId: null, createdAt: NOW - 90 * H, updatedAt: NOW - 70 * H },
   { id: 'q2', title: 'A conversation with a title long enough to wrap across lines', projectId: null, updatedAt: NOW },
  ], features: [] });
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [], before: null });
  return out({});
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
async function drag(page, source, target, position) {
 await source.hover(); await page.mouse.down(); const box = await source.boundingBox(); await page.mouse.move(box.x + box.width / 2 + 6, box.y + box.height / 2 + 6, { steps: 3 });
 await page.waitForTimeout(80); await target.hover({ position });
 const aim = await target.boundingBox(), at = { x: aim.x + (position?.x ?? aim.width / 2), y: aim.y + (position?.y ?? aim.height / 2) };
 await page.mouse.move(at.x + 2, at.y, { steps: 3 }); await page.mouse.move(at.x, at.y, { steps: 2 });
 await page.mouse.up();
}
async function checkAlignment(row, titleSelector, actionSelector, label, { wraps = false } = {}) {
 const { textY, lines, icons } = await row.evaluate((element, { titleSelector, actionSelector }) => {
  const title = element.querySelector(titleSelector);
  const range = document.createRange(); range.selectNodeContents(title);
  const rect = range.getBoundingClientRect();
  const centerY = box => (box.top + box.bottom) / 2;
  return {
   textY: centerY(rect), lines: range.getClientRects().length,
   icons: [...element.querySelectorAll(actionSelector)].map(control => {
    const icon = control.matches('svg') ? control : control.querySelector('svg');
    return { buttonY: centerY(control.getBoundingClientRect()), iconY: icon && centerY(icon.getBoundingClientRect()), hidden: icon?.getAttribute('aria-hidden') };
   }),
  };
 }, { titleSelector, actionSelector });
 if (wraps) assert.ok(lines > 1, `${label}: fixture must exercise wrapping`);
 assert.ok(icons.length, `${label}: no controls found`);
 for (const { buttonY, iconY, hidden } of icons) {
  assert.ok(Math.abs(buttonY - textY) <= 1.5, `${label}: action center ${buttonY} differs from title center ${textY}`);
  assert.equal(hidden, 'true', `${label}: action uses a decorative SVG`);
  assert.ok(Math.abs(iconY - buttonY) <= 1, `${label}: icon is centered within its control`);
 }
}
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 const group = page.locator('.workspace-agent-group[data-agent-id="h"]'), other = page.locator('.workspace-agent-group[data-agent-id="p"]');
 await group.locator('.workspace-stream-row').first().waitFor({ timeout: 8000 });
 const shown = async (scope = group, area = '.standalone-chats') => scope.locator(`${area} > .workspace-stream-row`).evaluateAll(rows => rows.map(row => row.querySelector('button').textContent.trim()));
 const dormantTitles = async (scope = group) => scope.locator('.workspace-dormant .workspace-stream-row').evaluateAll(rows => rows.map(row => row.querySelector('button').textContent.trim()));
 const chooseSort = async (scope, label) => { await scope.locator('[data-sort-button]').click(); await page.getByRole('menuitem', { name: new RegExp(label) }).click(); };

 // 1. Default: latest activity; 24 h of silence rests (Delta, Echo), nothing is removed.
 assert.deepEqual(await shown(), ['Alpha', 'Bravo', 'Charlie']);
 const area = group.locator('.workspace-dormant');
 assert.equal(await area.count(), 1); assert.match(await area.locator('summary').textContent(), /Ruhend \/ Dormant · 2/);
 assert.equal(await area.evaluate(element => element.open), false, 'the dormant area is folded');
 const summary = area.locator('summary');
 await summary.press('Enter');
 assert.deepEqual(await dormantTitles(), ['Delta', 'Echo'], 'dormant chats keep the sort order and stay reachable');
 assert.equal(await other.locator('.workspace-dormant').count(), 1, 'the other agent: its one old chat rests too');
 const checkSidebar = async (target, width) => {
  const hayate = target.locator('[data-agent-id="h"]');
  await checkAlignment(target.locator('[data-stream-id="q2"]'), 'button:first-child', 'button:last-child', `${width}px wrapped chat`, { wraps: true });
  await checkAlignment(hayate.locator('.workspace-dormant .workspace-stream-row').first(), 'button:first-child', 'button:last-child', `${width}px dormant chat`);
  await checkAlignment(hayate.locator('.workspace-agent-header'), 'button:first-child', 'button:not(:first-child)', `${width}px agent header`);
  await checkAlignment(hayate.locator('details[data-project-id="folder"] > summary'), 'button:first-child', 'button:not(:first-child)', `${width}px project`, { wraps: true });
  await checkAlignment(hayate.locator('.workspace-dormant > summary'), 'span', 'svg', `${width}px dormant header`);
 };
 await checkSidebar(page, 1180);
 const projectToggle = group.getByRole('button', { name: 'Expand or collapse A project with a title that wraps' });
 assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true', 'the project starts expanded');
 await projectToggle.press('Space');
 await page.waitForFunction(() => document.querySelector('[data-project-id="folder"] .workspace-disclosure')?.getAttribute('aria-expanded') === 'false');
 await projectToggle.press('Enter');
 await page.waitForFunction(() => document.querySelector('[data-project-id="folder"] .workspace-disclosure')?.getAttribute('aria-expanded') === 'true');
 const mobile = await browser.newPage({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
 await mobile.goto(origin);
 // The legacy header can mount before workspace startup finishes; use the workspace drawer toggle.
 await mobile.locator('.workspace-screen > header').getByRole('button', { name: 'Conversations', exact: true }).click();
 await mobile.locator('[data-agent-id="h"] .workspace-dormant > summary').click();
 await checkSidebar(mobile, 320);
 await mobile.getByRole('button', { name: 'Settings for Delta' }).click();
 const pin = mobile.getByRole('menuitem', { name: 'Pin to top', exact: true });
 await pin.waitFor({ timeout: 5000 });
 await mobile.keyboard.press('Escape');
 await pin.waitFor({ state: 'hidden', timeout: 5000 });
 assert.ok(await mobile.locator('aside').isVisible(), 'the chat menu does not close the drawer');
 await mobile.close();

 // 2. The sort icon: every mode, saved per agent on the server.
 await chooseSort(group, 'Oldest activity');
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Charlie');
 assert.deepEqual(await shown(), ['Charlie', 'Bravo', 'Alpha']); assert.deepEqual(await dormantTitles(), ['Echo', 'Delta']);
 assert.deepEqual(saves.at(-1), { sort: { agent: 'h', mode: 'activity-oldest' } });
 await chooseSort(group, 'Newest first');
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Charlie');
 assert.deepEqual(await shown(), ['Charlie', 'Bravo', 'Alpha'], 'newest created first: Charlie (80 h) < Bravo (90 h) < Alpha (100 h)');
 await chooseSort(group, 'Oldest first');
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Alpha');
 assert.deepEqual(await shown(), ['Alpha', 'Bravo', 'Charlie']);
 assert.deepEqual(await shown(other, '.workspace-dormant'), ['Quiet PI chat'], 'the other agent is not touched by this agent\'s sort');
 assert.equal(JSON.stringify(prefs.sort), JSON.stringify({ h: 'oldest' }));
 await chooseSort(group, 'Latest activity');
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Alpha');
 assert.deepEqual(prefs.sort, {}, 'the default is not stored');

 // 3. Custom: starts from the order seen now, then drag and drop; stored on the server (one list per agent).
 await chooseSort(group, 'Custom');
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .is-reorderable').length >= 3);
 assert.deepEqual(await shown(), ['Alpha', 'Bravo', 'Charlie'], 'switching to custom changes nothing visible');
 assert.deepEqual(prefs.order.h, ['chat:h:c1', 'chat:h:c2', 'chat:h:c3', 'chat:h:c4', 'chat:h:c5']);
 const row = title => group.locator('.standalone-chats > .workspace-stream-row', { hasText: title }).first();
 const box = await row('Alpha').boundingBox();
 await drag(page, row('Charlie'), row('Alpha'), { x: 20, y: 3 });
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Charlie', null, { timeout: 5000 });
 assert.deepEqual(await shown(), ['Charlie', 'Alpha', 'Bravo'], 'Charlie dropped in front of Alpha');
 assert.deepEqual(saves.at(-1).order, { agent: 'h', keys: ['chat:h:c3', 'chat:h:c1', 'chat:h:c2', 'chat:h:c4', 'chat:h:c5'] }, 'dormant chats keep their place after the shown ones');
 await drag(page, row('Charlie'), row('Bravo'), { x: 20, y: box.height - 3 });
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .standalone-chats .workspace-stream-row button')?.textContent.trim() === 'Alpha', null, { timeout: 5000 });
 assert.deepEqual(await shown(), ['Alpha', 'Bravo', 'Charlie'], 'dropped behind the last one');
 assert.equal(await other.locator('.is-reorderable').count(), 0, 'the other agent has no custom order');

 // 3b. A chat of the dormant area is dropped into the list in use (custom order): it is placed there.
 if (!await area.evaluate(element => element.open)) await area.locator('summary').click();
 await area.locator('.workspace-stream-row', { hasText: 'Delta' }).waitFor();
 await drag(page, area.locator('.workspace-stream-row', { hasText: 'Delta' }), row('Bravo'), { x: 20, y: 3 });
 for (const end = Date.now() + 5000; Date.now() < end && prefs.order.h.indexOf('chat:h:c4') !== prefs.order.h.indexOf('chat:h:c2') - 1;) await page.waitForTimeout(50);
 assert.ok(prefs.order.h.indexOf('chat:h:c4') === prefs.order.h.indexOf('chat:h:c2') - 1, `Delta stands in front of Bravo: ${prefs.order.h}`);

 // 4. Another device: a fresh browser context reads the same order from the server.
 const second = await browser.newContext({ viewport: { width: 1180, height: 820 } }).then(context => context.newPage());
 await second.goto(origin);
 const group2 = second.locator('.workspace-agent-group[data-agent-id="h"]'); await group2.locator('.workspace-stream-row').first().waitFor({ timeout: 8000 });
 assert.deepEqual(await group2.locator('.standalone-chats > .workspace-stream-row').evaluateAll(rows => rows.map(r => r.querySelector('button').textContent.trim())), ['Alpha', 'Bravo', 'Charlie'], 'same order on the second device');
 await second.close();

 // 5. Dormant interval: per agent, with a central default.
 await group.locator('[data-sort-button]').click(); await page.getByRole('menuitem', { name: /Ruhend \/ Dormant…/ }).click();
 const dialog = page.getByRole('dialog');
 await dialog.getByLabel(/Interval for Hayate agent/).fill('4');
 await dialog.getByRole('button', { name: 'Save' }).click();
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-dormant .workspace-stream-row').length === 3, null, { timeout: 5000 });
 assert.deepEqual(prefs.dormant, { hours: 24, agents: { h: 4 } }, 'this agent: 4 h; the central default is untouched');
 assert.deepEqual((await dormantTitles()).sort(), ['Charlie', 'Delta', 'Echo'], 'Charlie (5 h) rests now too');
 assert.deepEqual(await dormantTitles(), ['Delta', 'Charlie', 'Echo'], 'the dormant area follows the custom order: Delta was put in front of Bravo, then Charlie, Echo stays unknown (last)');
 assert.equal(await other.locator('.workspace-dormant').count(), 1, 'the other agent still uses the central default');
 await dialog.getByLabel(/Interval for Hayate agent/).fill('abc'); await dialog.getByRole('button', { name: 'Save' }).click();
 assert.match(await dialog.getByRole('status').textContent(), /whole hours/, 'a bad value is refused in the dialog, nothing is sent'); assert.equal(prefs.dormant.agents.h, 4);
 await dialog.getByLabel(/Interval for Hayate agent/).fill('');
 await dialog.getByLabel(/Central default/).fill('0');
 await dialog.getByRole('button', { name: 'Save' }).click();
 await page.waitForFunction(() => !document.querySelector('.workspace-agent-group[data-agent-id="h"] .workspace-dormant') && !document.querySelector('.workspace-agent-group[data-agent-id="p"] .workspace-dormant'), null, { timeout: 5000 });
 // The page applies a change at once and saves it right after: wait for the server to hold it.
 for (const end = Date.now() + 5000; Date.now() < end && JSON.stringify(prefs.dormant) !== JSON.stringify({ hours: 0, agents: {} });) await page.waitForTimeout(50);
 assert.deepEqual(prefs.dormant, { hours: 0, agents: {} }, 'empty = back to the default; 0 = never rests');
 assert.deepEqual(await shown(), ['Alpha', 'Delta', 'Bravo', 'Charlie', 'Echo'], 'nothing rests, nothing is lost (in the custom order)');

 assert.deepEqual(errors, []);
 console.log('Chat sort order and dormant area work, per agent and across devices.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
