import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { applyPins } from '../dashboard/public/pin-order.js';

// Timeline rail: a vertical line right of the chat with a circle per message I sent.
// Hover shows the message and its time, a click scrolls the chat to it. The DOM stays bounded.
// Pinned chats: pin from the menu, drag to reorder, the order is kept on the server and survives a reload; per agent; no duplicates in the lists below.
let prefs = { theme: 'green', mode: 'system', hidden: [], pinned: [], pageTitle: '', headerTitle: '', revision: 0 }; const saves = [];
// Delta lives in a project: pinned, it stands in the pinned list ONLY, not a second time in its project.
const chats = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((title, i) => ({ id: 'c' + i, title, projectId: title === 'Delta' ? 'proj' : null, updatedAt: 1000 - i }));
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') {
  if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; const patch = JSON.parse(raw); saves.push(patch); prefs = { ...prefs, pinned: applyPins(prefs.pinned, patch), revision: prefs.revision + 1 }; }
  return out(prefs);
 }
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }, { id: 'p', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/') && req.url.endsWith('/request')) {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: req.url.includes('/h/') ? [{ id: 'proj', title: 'Project X', parentId: null, updatedAt: 1 }] : [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: req.url.includes('/h/') ? chats : [{ id: 'c0', title: 'Alpha (PI)', projectId: null, updatedAt: 5 }], features: [] });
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
// A drag like a person does it: press, move a little (the sidebar shows its drop zones), aim at the target as it is NOW; release=false keeps holding.
async function drag(page, source, target, position, release = true) {
 await source.hover(); await page.mouse.down(); const box = await source.boundingBox(); await page.mouse.move(box.x + box.width / 2 + 6, box.y + box.height / 2 + 6, { steps: 3 });
 await page.waitForTimeout(80); await target.hover({ position });
 // A hand keeps moving over the target; the browser fires dragover only while the pointer moves.
 const aim = await page.evaluate(() => 0).then(() => target.boundingBox()); const at = { x: aim.x + (position?.x ?? aim.width / 2), y: aim.y + (position?.y ?? aim.height / 2) };
 await page.mouse.move(at.x + 2, at.y, { steps: 3 }); await page.mouse.move(at.x, at.y, { steps: 2 });
 if (release) await page.mouse.up();
}
async function marked(page, selector, className, expected = true) { try { await page.waitForFunction(([s, c, e]) => document.querySelector(s)?.classList.contains(c) === e, [selector, className, expected], { timeout: 3000 }); return expected; } catch { return !expected; } }
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 const group = page.locator('.workspace-agent-group[data-agent-id="h"]');
 await group.locator('.workspace-stream-row').first().waitFor({ timeout: 8000 });
 const titles = async () => group.locator('.workspace-stream-row .workspace-row-button, .workspace-stream-row > button:first-child').allTextContents().then(list => list.map(text => text.trim()));
 const order = async () => group.locator('.workspace-stream-row').evaluateAll(rows => rows.map(row => row.querySelector('button')?.textContent.trim()));
 assert.deepEqual((await order()).sort(), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'], 'nothing pinned: every chat once');
 assert.equal(await group.locator('.workspace-pinned').count(), 0);
 // Pin from the menu (right click).
 const menuPin = async title => { await group.locator('.workspace-stream-row', { hasText: title }).first().click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Pin to top' }).click(); };
 await menuPin('Delta'); await group.locator('.workspace-pinned').waitFor({ timeout: 4000 });
 await menuPin('Charlie'); await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row').length === 2);
 assert.deepEqual(await order(), ['Delta', 'Charlie', 'Alpha', 'Bravo', 'Echo'], 'pinned first in pin order, never twice, the rest keeps its order');
 assert.deepEqual(saves.map(s => s.pin), [['chat:h:c3'], ['chat:h:c2']], 'saved one item at a time');
 assert.equal(await group.locator('.workspace-pinned .workspace-pin-mark').count(), 2, 'each pinned chat is marked');
 assert.equal(await page.locator('.workspace-agent-group[data-agent-id="p"] .workspace-pinned').count(), 0, 'the other agent has no pinned chats (same id c0 elsewhere)');
 // Drag Charlie above Delta.
 const pinned = group.locator('.workspace-pinned .workspace-stream-row');
 const first = await pinned.nth(0).boundingBox();
 await drag(page, pinned.nth(1), pinned.nth(0), { x: 40, y: 3 });
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row')?.textContent.includes('Charlie'), null, { timeout: 4000 });
 assert.deepEqual(await order(), ['Charlie', 'Delta', 'Alpha', 'Bravo', 'Echo'], 'the drop put Charlie in front of Delta');
 assert.deepEqual(saves.at(-1), { move: { key: 'chat:h:c2', before: 'chat:h:c3' } }, 'saved as one move');
 const count = saves.length;
 // Dropping where it already stands saves nothing; dragging an unpinned chat onto the pinned list does not pin it.
 await drag(page, pinned.nth(0), pinned.nth(0), { x: 40, y: 3 }); await page.waitForTimeout(300);
 assert.equal(saves.length, count, 'no change, no save'); assert.deepEqual(await order(), ['Charlie', 'Delta', 'Alpha', 'Bravo', 'Echo']);
 // While a chat is held over the pinned list a line shows where it lands (in front of the row under the pointer).
 const echo = group.locator('.workspace-stream-row', { hasText: 'Echo' }).first();
 await drag(page, echo, pinned.nth(1), { x: 40, y: 3 }, false);
 await page.waitForSelector('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row.is-drop-before', { timeout: 3000 }).catch(() => {});
 assert.equal(await group.locator('.workspace-pinned .workspace-stream-row.is-drop-before').count(), 1, 'the drop line is visible while dragging');
 assert.equal(await group.locator('.workspace-pinned .workspace-stream-row.is-drop-before').evaluate(row => row.dataset.pinKey), 'chat:h:c3', 'the line stands in front of Delta');
 assert.equal(await group.locator('.workspace-pinned').evaluate(el => el.classList.contains('is-drop-target')), true, 'the pinned area is outlined as the target');
 assert.equal(await page.locator('.workspace-agent-group[data-agent-id="p"] .is-drop-target, .workspace-agent-group[data-agent-id="p"] .is-drop-before').count(), 0, 'the other agent shows no target');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, '-pinned-drag.png') });
 await page.mouse.up();
 // Dropping an unpinned chat on the pinned list pins it, at that place.
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row').length === 3);
 assert.deepEqual(saves.at(-1), { pin: ['chat:h:c4'], move: { key: 'chat:h:c4', before: 'chat:h:c3' } }, 'one save: pin and place');
 assert.deepEqual(await order(), ['Charlie', 'Echo', 'Delta', 'Alpha', 'Bravo'], 'Echo is pinned between Charlie and Delta');
 assert.equal(await page.locator('.is-drop-before, .is-drop-last, .is-drop-target, .is-dragging, .dnd-home').count(), 0, 'no mark is left after the drop');
 // A chat of ANOTHER agent is never accepted by this pinned list.
 const before = saves.length;
 await drag(page, page.locator('.workspace-agent-group[data-agent-id="p"] .workspace-stream-row').first(), group.locator('.workspace-pinned .workspace-stream-row').first(), { x: 40, y: 3 }, false);
 assert.equal(await group.locator('.is-drop-before, .is-drop-target').count(), 0, 'another agent chat gets no drop target here');
 await page.mouse.up(); await page.waitForTimeout(300); assert.equal(saves.length, before, 'and nothing is saved');
 await group.locator('.workspace-pinned .workspace-stream-row', { hasText: 'Echo' }).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Unpin' }).click();
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row').length === 2);
 assert.deepEqual(await order(), ['Charlie', 'Delta', 'Alpha', 'Bravo', 'Echo']);
 // Reorder with the menu (the keyboard way), unpin, and reload keeps the server's order.
 await pinned.nth(0).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Move pin down' }).click();
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row')?.textContent.includes('Delta'));
 assert.deepEqual(await order(), ['Delta', 'Charlie', 'Alpha', 'Bravo', 'Echo']);
 await page.reload(); await group.locator('.workspace-stream-row').first().waitFor({ timeout: 8000 });
 assert.deepEqual(await order(), ['Delta', 'Charlie', 'Alpha', 'Bravo', 'Echo'], 'after a reload the server order is shown');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 await group.locator('.workspace-pinned .workspace-stream-row').first().click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Unpin' }).click();
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row').length === 1);
 assert.deepEqual(await order(), ['Charlie', 'Delta', 'Alpha', 'Bravo', 'Echo'], 'an unpinned chat returns to its normal place: Delta in its project, above the chats without one');
 await group.locator('.workspace-pinned .workspace-stream-row').first().click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Unpin' }).click();
 await page.waitForFunction(() => document.querySelectorAll('.workspace-pinned').length === 0);
 assert.deepEqual(await order(), ['Delta', 'Alpha', 'Bravo', 'Charlie', 'Echo']);
 assert.equal(await group.locator('details[data-project-id="proj"] .workspace-stream-row').count(), 1, 'Delta is back in its project');
 // Nothing pinned: a drop zone shows up while a chat of this agent is held, and dropping there pins it.
 assert.equal(await group.locator('.workspace-pin-drop').isVisible(), false, 'the empty drop zone is hidden at rest');
 await drag(page, group.locator('.workspace-stream-row', { hasText: 'Alpha' }).first(), group.locator('.workspace-pin-drop'), undefined, false);
 assert.equal(await group.locator('.workspace-pin-drop').isVisible(), true, 'the drop zone is shown while dragging');
 assert.equal(await marked(page, '.workspace-agent-group[data-agent-id="h"] .workspace-pin-drop', 'is-drop-target'), true, 'and outlined under the pointer');
 await page.mouse.up();
 await page.waitForFunction(() => document.querySelectorAll('.workspace-agent-group[data-agent-id="h"] .workspace-pinned .workspace-stream-row').length === 1);
 assert.deepEqual(saves.at(-1), { pin: ['chat:h:c0'] }, 'pinned by dropping on the empty zone');
 assert.equal(await group.locator('.workspace-pin-drop').count(), 0);
 assert.deepEqual(errors, []);
 console.log('pinned chats: pin from the menu or by drop, drop line visible, drag and menu reorder, kept on the server, per agent');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
