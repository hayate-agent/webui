import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Opening a chat lands on the last visible message (also when the page is slow to settle: late images / measured rows), and a round arrow
// appears whenever the reader is NOT at the end; one click brings the view to the end and the arrow goes away.
const total = 300;
const mk = i => ({ id: `m${i}`, role: i % 10 === 0 ? 'user' : 'assistant', text: i % 10 === 0 ? `Question ${i}` : `Answer ${i}. `.repeat(i % 7 === 0 ? 120 : 15), timestamp: Date.UTC(2026, 10, 29, 8, 0, 0) + i * 60000 });
const all = Array.from({ length: total }, (_, i) => mk(i));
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
  if (capability === 'streams') return out({ streams: [{ id: 's', title: 'Long chat', projectId: null }], features: [] });
  if (input.action === 'read') { const end = input.before ? all.findIndex(m => m.id === input.before) : all.length, start = Math.max(0, end - 64); return out({ id: 's', title: 'Long chat', busy: false, messages: all.slice(start, end), before: start > 0 ? all[start].id : null }); }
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
 const gap = () => page.evaluate(() => { const body = document.querySelector('.workspace-content'); return Math.round(body.scrollHeight - body.scrollTop - body.clientHeight); });
 const lastShown = () => page.evaluate(() => { const body = document.querySelector('.workspace-content'), rows = [...body.querySelectorAll('[data-history-id]')], box = body.getBoundingClientRect(); const visible = rows.filter(row => row.getBoundingClientRect().bottom > box.top && row.getBoundingClientRect().top < box.bottom); return visible.at(-1)?.dataset.historyId; });
 const jump = page.getByRole('button', { name: /Scroll to (the )?(latest|end|bottom)|Jump to (the )?(bottom|end)|Nach unten/i });
 const slow = Number(process.env.SLOW ?? 1); if (slow > 1) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: slow });
 await page.goto(origin);
 await page.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 await page.locator('[data-history-id]').first().waitFor({ timeout: 8000 });
 // Opened by a click: the view stands at the end, and (after settling) still does.
 for (const wait of [300, 1500, 3500]) { await page.waitForTimeout(wait === 300 ? 300 : wait - (wait === 1500 ? 300 : 1500)); assert.ok(await gap() <= 8, `after ${wait} ms the view is at the end (gap ${await gap()})`); }
 assert.equal(await lastShown(), `m${total - 1}`, 'the last message is the one in view');
 assert.equal(await jump.count(), 0, 'at the end there is no arrow');

 // A short move up (less than the follow zone) stays where the reader put it: it must not be pulled back to the end (on a phone that
 // looked like "I can hardly scroll up, it takes several attempts").
 await page.mouse.move(600, 400);
 for (const delta of [-30, -40, -60]) {
  await page.evaluate(() => { const b = document.querySelector('.workspace-content'); b.scrollTop = b.scrollHeight; }); await page.waitForTimeout(250);
  await page.mouse.wheel(0, delta); await page.waitForTimeout(600);
  const away = await gap();
  assert.ok(away >= Math.abs(delta) - 6, `a ${delta} px move up stays (gap ${away}), it is not pulled back to the end`);
 }
 await page.evaluate(() => { const b = document.querySelector('.workspace-content'); b.scrollTop = b.scrollHeight; }); await page.waitForTimeout(250);

 // A live update arriving while the reader is a little above the end must not pull them down (an agent that streams updates all the time).
 await page.evaluate(() => { const b = document.querySelector('.workspace-content'); b.scrollTop = b.scrollHeight - b.clientHeight - 0; b.scrollTop -= 40; }); await page.waitForTimeout(300);
 const before = await gap(); await page.evaluate(() => window.dispatchEvent(new Event('resize'))); await page.waitForTimeout(800);
 assert.ok(await gap() >= before - 4, `a resize/update leaves a reader who is 40 px above the end where they are (gap ${before} -> ${await gap()})`);
 // The same with a finger (phone): the finger goes down (touchstart) and the view moves up by a short distance, once. Dispatched directly: a
 // synthesized DevTools touch gesture is not delivered on every machine (it did nothing on the CI runner), which proves nothing either way.
 for (const distance of [30, 60, 120]) {
  await page.evaluate(() => { const b = document.querySelector('.workspace-content'); b.scrollTop = b.scrollHeight; }); await page.waitForTimeout(250);
  await page.evaluate(distance => { const b = document.querySelector('.workspace-content'); b.dispatchEvent(new Event('touchstart', { bubbles: true })); b.scrollTop -= distance; }, distance);
  await page.waitForTimeout(700);
  const away = await gap();
  assert.ok(away >= distance - 8, `a ${distance} px move up with the finger stays (gap ${away}), first attempt`);
 }
 await page.evaluate(() => { const b = document.querySelector('.workspace-content'); b.scrollTop = b.scrollHeight; }); await page.waitForTimeout(250);

 // Away from the end: the arrow shows, one click returns to the end and the arrow goes away.
 await page.evaluate(() => { document.querySelector('.workspace-content').scrollTop -= 1500; });
 await jump.waitFor({ state: 'visible', timeout: 4000 });
 assert.ok(await gap() > 200);
 await jump.click();
 await page.waitForFunction(() => { const body = document.querySelector('.workspace-content'); return body.scrollHeight - body.scrollTop - body.clientHeight <= 8; }, null, { timeout: 4000 });
 await page.waitForFunction(() => !document.querySelector('.chat-to-end') || document.querySelector('.chat-to-end').hidden, null, { timeout: 4000 });
 assert.equal(await lastShown(), `m${total - 1}`);

 // Reload on the chat's address: also lands at the end.
 await page.goto(origin + '/#/chat/h/s'); await page.reload();
 await page.locator('[data-history-id]').first().waitFor({ timeout: 8000 }); await page.waitForTimeout(1500);
 assert.ok(await gap() <= 8, `a reload on the chat's address lands at the end (gap ${await gap()})`);
 assert.deepEqual(errors, []); console.log('Open at the end; arrow to the end appears away from it.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
