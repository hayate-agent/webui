// The sidebar is redrawn while an agent works (renderTree replaces every row). A menu that is open meanwhile must stay where it was opened.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: Array.from({ length: 30 }, (_, i) => ({ id: 's' + i, title: `Chat ${i}`, projectId: null })), features: ['turn-control-v1', 'pi-chat-bindings'] });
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
 await page.getByRole('button', { name: 'Chat 12', exact: true }).first().waitFor({ timeout: 8000 });
 const more = page.locator('[aria-label="Settings for Chat 12"]').first();
 await more.scrollIntoViewIfNeeded(); await more.click();
 const menu = page.locator('.ui-action-menu').first(); await menu.waitFor();
 const opened = await menu.boundingBox();
 // Beside its row: directly below it, or directly above it when it does not fit below - never thrown to the top of the page.
 const anchor = await more.boundingBox();
 const gapBelow = opened.y - (anchor.y + anchor.height), gapAbove = anchor.y - (opened.y + opened.height);
 assert.ok((gapBelow >= -2 && gapBelow < 24) || (gapAbove >= -2 && gapAbove < 24), `the menu opens beside its row (menu ${JSON.stringify(opened)}, row ${JSON.stringify(anchor)})`);
 // The chat list is redrawn under the open menu: every row is replaced by a new element.
 const redrawn = await page.evaluate(() => { const tree = document.querySelector('nav.workspace-tree'); const rows = [...tree.children]; tree.replaceChildren(...rows.map(row => row.cloneNode(true))); return rows.length; });
 assert.ok(redrawn > 0, 'the sidebar had rows to redraw');
 await page.waitForTimeout(400);
 const after = await menu.boundingBox();
 assert.ok(after, 'the menu is still open');
 assert.ok(Math.abs(after.y - opened.y) < 4 && Math.abs(after.x - opened.x) < 4, `the menu stayed where it was: ${JSON.stringify(opened)} -> ${JSON.stringify(after)}`);
 // Another menu afterwards works as usual, and Escape closes it.
 await page.keyboard.press('Escape'); await menu.waitFor({ state: 'detached', timeout: 3000 });
 assert.deepEqual(errors, []); console.log('menu stays ok');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
