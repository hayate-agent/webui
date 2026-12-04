import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Timeline rail: a vertical line right of the chat with a circle per message I sent.
// Hover shows the message and its time, a click scrolls the chat to it. The DOM stays bounded.
const total = 120;
const mk = i => ({ id: `m${i}`, role: i % 10 === 0 ? 'user' : 'assistant', text: i % 10 === 0 ? `Question number ${i}` : `Answer ${i}. `.repeat(30), at: Date.UTC(2026, 10, 29, 8, 0, 0) + i * 60000 });
const messages = Array.from({ length: total }, (_, i) => mk(i));
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: [{ id: 's', title: 'Long chat', projectId: null }, { id: 'e', title: 'Empty chat', projectId: null }], features: [] });
  if (input.action === 'read') return out(input.streamId === 's' ? { id: 's', title: 'Long chat', busy: false, messages, before: null } : { id: 'e', title: 'Empty chat', busy: false, messages: [{ id: 'only', role: 'assistant', text: 'Nothing sent yet', at: 1 }], before: null });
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
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Empty chat', exact: true }).first().click();
 await page.locator('.workspace-content').first().waitFor(); await page.waitForTimeout(500);
 assert.equal(await page.locator('.pinned-message:not([hidden])').count(), 0, 'a chat without a sent message pins nothing');
 await page.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 const pinned = page.locator('.pinned-message'), body = page.locator('.workspace-content').first();
 // The chat opens at its end: the newest question (m110) is nine long answers above the visible part.
 await page.locator('.pinned-message:not([hidden])').waitFor({ timeout: 6000 });
 const show = await pinned.locator('.pinned-message-text').textContent();
 assert.equal(show, 'Question number 110', 'the NEWEST sent message is pinned, not an older one');
 assert.match(await pinned.locator('.pinned-message-label').textContent(), /Your last message/);
 assert.ok((await pinned.locator('.pinned-message-time').textContent()).length >= 4, 'with its time');
 const box = await pinned.boundingBox(), area = await body.boundingBox();
 assert.ok(box.y >= area.y - 1 && box.y < area.y + 20, 'at the top of the chat');
 assert.ok(box.x >= area.x - 1 && box.x + box.width <= area.x + area.width + 1, 'inside the chat column (not over the rail)');
 const paint = await pinned.locator('button').evaluate(node => { const style = getComputedStyle(node); return { bg: style.backgroundColor, left: style.borderLeftWidth }; });
 assert.ok(!/rgba\(.*, 0(\.\d+)?\)$/.test(paint.bg) && paint.bg !== 'rgba(0, 0, 0, 0)', `the card is opaque, the chat text does not show through (${paint.bg})`);
 assert.equal(paint.left, '3px', 'accent bar');
 // It floats over the chat: nothing moves when it appears or disappears.
 assert.ok(Math.abs(area.height - (await page.locator('.workspace-chat-area').boundingBox()).height) < 1, 'the history keeps the full height');
 // Scrolling up to older messages keeps it; the rail still works.
 await body.evaluate(node => { node.scrollTop = 400; }); await page.waitForTimeout(400);
 assert.equal(await pinned.isVisible(), true, 'still pinned while reading older messages');
 // Right at the top of the history it steps aside: it would cover the first row and the "Load earlier messages" button.
 await body.evaluate(node => { node.scrollTop = 0; }); await page.waitForFunction(() => document.querySelector('.pinned-message')?.hidden === true, null, { timeout: 4000 });
 await body.evaluate(node => { node.scrollTop = 60; }); await page.waitForTimeout(300);
 assert.equal(await pinned.isVisible(), false, 'still aside just below the top');
 await body.evaluate(node => { node.scrollTop = 400; }); await page.waitForFunction(() => document.querySelector('.pinned-message')?.hidden === false, null, { timeout: 4000 });
 // A click jumps to that message and the pin goes away (the message is visible then).
 await pinned.locator('button').click();
 await page.waitForFunction(() => document.querySelector('.pinned-message')?.hidden === true, null, { timeout: 6000 });
 const target = page.locator('[data-history-id="m110"]'); await target.waitFor({ timeout: 4000 });
 const at = await target.boundingBox(); assert.ok(at.y >= area.y - 2 && at.y < area.y + area.height, 'the message is in view after the click');
 // Reaching the end by scrolling: the question is out of view again, the pin returns.
 await body.evaluate(node => { node.scrollTop = node.scrollHeight; }); await page.waitForFunction(() => document.querySelector('.pinned-message')?.hidden === false, null, { timeout: 6000 });
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 // Phone and tablet: the pinned message is not shown at all (it sat in the way there); wide again: it returns.
 for (const width of [390, 900]) { await page.setViewportSize({ width, height: 780 }); await page.waitForTimeout(500); assert.equal(await pinned.isVisible(), false, `${width}px: no pinned message`); }
 await page.setViewportSize({ width: 1180, height: 820 }); await page.waitForTimeout(500);
 await body.evaluate(node => { node.scrollTop = node.scrollHeight; }); await page.waitForFunction(() => document.querySelector('.pinned-message')?.hidden === false, null, { timeout: 6000 });
 assert.equal(await pinned.isVisible(), true, 'wide again: the pinned message is back');
 assert.deepEqual(errors, []);
 console.log('pinned last message: shown while out of view, jumps there, hides when visible, keeps layout');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
