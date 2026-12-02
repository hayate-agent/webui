import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { railMarks } from '../dashboard/public/rail-marks.js';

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
// Pure placement: crowded circles share a slot, every sent message keeps at most one circle, none for replies.
{
 const marks = railMarks(messages, 600);
 assert.ok(marks.length >= 1 && marks.length <= 12, `at most one circle per 10th message (${marks.length})`);
 assert.ok(marks.every(mark => mark.message.role === 'user'), 'only sent messages get a circle');
 assert.ok(marks.every((mark, i) => i === 0 || mark.top - marks[i - 1].top >= 12 - 1), 'circles never overlap');
 assert.deepEqual(railMarks([], 600), []); assert.equal(railMarks([{ id: 'a', role: 'user', text: 'x' }], 600).length, 1);
}
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 const rail = page.getByRole('navigation', { name: 'Messages I sent' });
 await rail.waitFor();
 const dots = rail.locator('.timeline-rail-dot');
 await dots.first().waitFor();
 const count = await dots.count();
 assert.ok(count >= 6 && count <= 12, `a circle for the sent messages (${count})`);
 // The rail sits to the right of the chat text, not on top of it.
 const railBox = await rail.boundingBox(), chatBox = await page.locator('.workspace-content').boundingBox();
 assert.ok(railBox.x >= chatBox.x + chatBox.width - 1, 'the rail is right of the chat');
 assert.ok(railBox.height > 300, 'the line spans the chat height');
 // Bounded DOM: the rail does not add one node per message and the history stays windowed.
 assert.ok(await page.locator('.history-viewport article').count() < total, 'history is still virtualized');
 // Hover: message text and time (the `at` of a Hayate agent) are shown.
 const target = dots.nth(Math.floor(count / 2)); const id = await target.getAttribute('data-message-id'); const n = Number(id.slice(1));
 const tip = rail.locator('.timeline-rail-tip');
 assert.equal(await tip.isVisible(), false, 'no tooltip until hovered');
 await target.hover();
 await tip.waitFor();
 assert.match(await tip.textContent(), new RegExp(`Question number ${n}`));
 const expectedTime = new Date(Date.UTC(2026, 10, 29, 8, 0, 0) + n * 60000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
 assert.ok((await tip.locator('time').textContent()).includes(expectedTime), `the tooltip shows the time ${expectedTime}`);
 await page.screenshot({ path: '/tmp/rail-hover-v2.png' });
 // The tooltip must be drawn ABOVE the chat text, not hidden behind it (visibility alone does not prove that).
 assert.equal(await page.evaluate(() => { const t = document.querySelector('.timeline-rail-tip'), r = t.getBoundingClientRect(); t.style.pointerEvents = 'auto'; const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return t.contains(e); }), true, 'the tooltip is on top of the chat text');
 await page.mouse.move(5, 5); await tip.waitFor({ state: 'hidden' });
 // Keyboard focus shows it as well.
 await target.focus(); await tip.waitFor(); await target.blur(); await tip.waitFor({ state: 'hidden' });
 // Click: the chat scrolls to that message.
 await target.click();
 const row = page.locator(`[data-history-id="${id}"]`); await row.waitFor();
 await page.waitForFunction(id => { const row = document.querySelector(`[data-history-id="${id}"]`), box = document.querySelector('.workspace-content').getBoundingClientRect(); const r = row?.getBoundingClientRect(); return r && r.top >= box.top - 2 && r.top < box.top + box.height / 2; }, id);
 assert.ok((await row.textContent()).includes(`Question number ${n}`), 'it scrolled to the clicked message');
 await page.waitForFunction(id => document.querySelector(`.timeline-rail-dot[data-message-id="${id}"]`)?.classList.contains('is-current'), id);
 // Scrolling the chat moves the highlighted circle.
 await page.locator('.workspace-content').evaluate(element => { element.scrollTop = element.scrollHeight; });
 await page.waitForFunction(id => !document.querySelector(`.timeline-rail-dot[data-message-id="${id}"]`)?.classList.contains('is-current'), id);
 // A chat without sent messages shows no rail at all.
 await page.getByRole('button', { name: 'Empty chat', exact: true }).first().click();
 await page.getByText('Nothing sent yet').waitFor();
 await rail.waitFor({ state: 'hidden' });
 // Phone width: circles stay big enough to tap and the rail does not cover the text.
 const phone = await browser.newContext({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });
 const mobile = await phone.newPage(); mobile.on('pageerror', error => errors.push(error.message));
 await mobile.goto(origin);
 // The drawer button of the chat header (the legacy header has one too, and disappears once the chat screen shows).
 await mobile.locator('.workspace-screen > header').getByRole('button', { name: 'Conversations' }).click();
 await mobile.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 const phoneDot = mobile.locator('.timeline-rail-dot').first(); await phoneDot.waitFor();
 const dotBox = await phoneDot.boundingBox(); const hit = await phoneDot.evaluate(el => { const style = getComputedStyle(el, '::after'); return { width: parseFloat(style.width), height: parseFloat(style.height) }; }); assert.ok(hit.width >= 14 && hit.height >= 14 && dotBox.width < 14, `phone circles are small, their touch area is at least 14 px (${JSON.stringify(hit)})`);
 const phoneRail = await mobile.locator('.timeline-rail').boundingBox(); assert.ok(phoneRail.x + phoneRail.width <= 390, 'the rail stays on screen');
 await phone.close();
 assert.deepEqual(errors, []);
 console.log('Timeline rail: circles for sent messages, hover text + time, click scrolls, current marker, hidden when empty, phone width passed.');
} finally { await browser.close(); await dashboard.stop?.(); backend.close(); }
