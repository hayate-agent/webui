// Folding panels away (wide screens): hiding the Agents panel leaves a tab at the RIGHT edge (not a bar above/beside the chat) and a click
// brings it back; the choice is per chat and remembered; with a dashboard the chat can be hidden; the conversation list can be folded.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const dash = 'Here:\n\n```openui\nroot = Stack([Metric("Open", 3)])\n```';
const records = [{ id: 'turn', source: 'turn', state: 'active', goal: 'Now', updatedAt: 1, hiddenTasks: 0, tasks: [{ id: 'a', label: 'bash: ls', state: 'running' }] }];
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
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Chat eins', projectId: null }, { id: 's2', title: 'Chat zwei', projectId: null }], features: ['work-list-v1'] });
  if (input.action === 'work') return out({ records, total: 1 });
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
const box = async locator => locator.boundingBox();
try {
 const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
 const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 // The footer of the left panel has no filler text.
 await page.locator('aside').first().waitFor({ state: 'attached' });
 assert.equal(await page.getByText('No external services or browser-side keys').count(), 0, 'the useless footer text is gone');
 // Chat with work, no dashboard: panel shown by default.
 await page.getByRole('button', { name: 'Chat zwei', exact: true }).first().click();
 const panel = page.locator('.work-panel'); await panel.waitFor({ state: 'visible', timeout: 8000 });
 const chatBox = await box(page.locator('.workspace-chat-column'));
 assert.equal(await panel.evaluate(el => el.classList.contains('is-collapsed')), false, 'default: shown');
 // Hide -> a tab at the right edge, the chat gets the width back, nothing above the chat.
 await panel.getByRole('button', { name: 'Hide', exact: true }).click();
 const tab = panel.locator('.work-panel-tab'); await tab.waitFor({ state: 'visible' });
 const tabBox = await box(tab), split = await box(page.locator('.workspace-split'));
 assert.ok(Math.abs(tabBox.x + tabBox.width - (split.x + split.width)) <= 2, `the tab sits at the right edge (${tabBox.x + tabBox.width} vs ${split.x + split.width})`);
 assert.ok(tabBox.width < 60, `a small tab, not a bar (${tabBox.width}px wide)`);
 const afterChat = await box(page.locator('.workspace-chat-column')); assert.ok(afterChat.y <= chatBox.y + 1, 'the chat did not move down (no bar above it)'); assert.ok(afterChat.width >= chatBox.width, 'the chat got the width back');
 assert.equal(await panel.locator('.work-panel-bar').isVisible(), false, 'no bar');
 // Per chat: another chat has its own default (shown); the choice comes back with chat one.
 await page.getByRole('button', { name: 'Chat eins', exact: true }).first().click(); await page.waitForTimeout(500);
 assert.equal(await panel.evaluate(el => el.classList.contains('is-collapsed')), false, 'chat one has no choice yet: shown');
 await page.getByRole('button', { name: 'Chat zwei', exact: true }).first().click(); await page.waitForTimeout(500);
 assert.equal(await panel.evaluate(el => el.classList.contains('is-collapsed')), true, 'chat two stays hidden');
 // Click on the tab shows it again, and the choice is remembered after a reload.
 await tab.click(); assert.equal(await panel.evaluate(el => el.classList.contains('is-collapsed')), false);
 await panel.getByRole('button', { name: 'Hide', exact: true }).click(); await tab.waitFor({ state: 'visible' });
 await page.reload(); await page.getByRole('button', { name: 'Chat zwei', exact: true }).first().click(); await panel.waitFor({ state: 'visible', timeout: 8000 });
 assert.equal(await panel.evaluate(el => el.classList.contains('is-collapsed')), true, 'remembered after a reload');
 // Dashboard chat: hide the CHAT beside the dashboard, the dashboard gets the width; show it again.
 await page.getByRole('button', { name: 'Chat eins', exact: true }).first().click();
 const stage = page.locator('.dashboard-stage'); await stage.waitFor({ state: 'visible', timeout: 8000 });
 const column = page.locator('.workspace-chat-column'); assert.equal(await column.isVisible(), true, 'default: the chat is shown');
 await panel.waitFor({ state: 'visible', timeout: 8000 });   // measure only when the Agents panel has loaded too
 const before = await box(stage);
 await stage.getByRole('button', { name: 'Hide chat', exact: true }).click();
 await column.waitFor({ state: 'hidden' });
 const wide = await box(stage); assert.ok(wide.width > before.width + 200, `the dashboard is wider (${before.width} -> ${wide.width})`);
 await page.getByRole('button', { name: 'Chat zwei', exact: true }).first().click(); await column.waitFor({ state: 'visible' });
 await page.getByRole('button', { name: 'Chat eins', exact: true }).first().click(); await stage.waitFor({ state: 'visible' }); await column.waitFor({ state: 'hidden' });
 // Folding the dashboard too must never leave the screen empty: the chat comes back with it.
 await stage.getByRole('button', { name: 'Hide', exact: true }).click(); await column.waitFor({ state: 'visible' });
 await stage.getByRole('button', { name: 'Show dashboard', exact: true }).click(); await column.waitFor({ state: 'hidden' });
 await stage.getByRole('button', { name: 'Show chat', exact: true }).click(); await column.waitFor({ state: 'visible' });
 // The left conversation list: fold and unfold, remembered.
 const aside = page.locator('aside').first(); assert.equal(await aside.isVisible(), true);
 const side = page.locator('.side-toggle').first(); assert.equal(await side.isVisible(), true, 'a switch for the left side exists');
 const mainBefore = await box(page.locator('.workspace-screen'));
 await side.click(); await aside.waitFor({ state: 'hidden' });
 const mainAfter = await box(page.locator('.workspace-screen')); assert.ok(mainAfter.width > mainBefore.width + 200, `the content uses the freed width (${mainBefore.width} -> ${mainAfter.width})`); assert.ok(mainAfter.x <= 1, 'and starts at the left edge');
 await page.reload(); await page.locator('.side-toggle').first().waitFor(); assert.equal(await page.locator('aside').first().isVisible(), false, 'remembered after a reload');
 await page.locator('.side-toggle').first().click(); await page.locator('aside').first().waitFor({ state: 'visible' });
 // Narrow screen: nothing of this changes the phone layout (no tab, no side switch, the drawer stays).
 await page.setViewportSize({ width: 600, height: 800 });
 assert.equal(await page.locator('.side-toggle').first().isVisible(), false, 'no side switch on a phone');
 assert.deepEqual(errors, []); console.log('Layout panels: right tab, per chat, hide chat beside a dashboard, fold the left side');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
