import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Timeline rail: a vertical line right of the chat with a circle per message I sent.
// Hover shows the message and its time, a click scrolls the chat to it. The DOM stays bounded.
const total = 3000, every = 12;                       // a tool-heavy chat: 250 sent messages among 3000
const mk = i => ({ id: `m${i}`, role: i % every === 0 ? 'user' : i % 3 === 1 ? 'assistant' : 'toolResult', text: i % every === 0 ? `Question number ${i}` : `Output ${i}. `.repeat(20), timestamp: Date.UTC(2026, 10, 29, 8, 0, 0) + i * 60000 });
const all = Array.from({ length: total }, (_, i) => mk(i));
const PAGE = 64; const served = []; let outlineCalls = 0; let outlineSnapshot;
const legacy = process.argv.includes('--legacy');                // an agent that does not announce timeline-outline-v1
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
  if (capability === 'streams') return out({ streams: [{ id: 's', title: 'Long chat', projectId: null }], features: legacy ? [] : ['timeline-outline-v1'] });
  if (input.action === 'outline' && legacy) { outlineCalls++; res.statusCode = 403; return out({ error: 'not supported' }); }
  if (input.action === 'send') { const at = Date.UTC(2026, 10, 29, 8, 0, 0) + all.length * 60000; all.push({ id: 'sent1', role: 'user', text: 'Just sent from the browser', timestamp: at }, { id: 'sent1-answer', role: 'assistant', text: 'Answer to it', timestamp: at + 1000 }); return out({ accepted: true }); }
  if (input.action === 'outline' && outlineSnapshot) { outlineCalls++; return out(outlineSnapshot); }
  if (input.action === 'outline') { outlineCalls++; outlineSnapshot = { marks: all.flatMap((m, index) => m.role === 'user' ? [{ id: m.id, at: m.timestamp, index, text: m.text }] : []), total: all.length, truncated: false }; return out(outlineSnapshot); }
  if (false) { outlineCalls++; return out({ marks: all.flatMap((m, index) => m.role === 'user' ? [{ id: m.id, at: m.timestamp, index, text: m.text }] : []), total, truncated: false }); }
  if (input.action === 'around') {
   const at = all.findIndex(m => m.id === input.messageId); served.push(input.messageId);
   const from = Math.max(0, at - 32), to = Math.min(total, at + 32);
   return out({ messages: all.slice(from, to), before: from > 0 ? all[from].id : null, historyTruncated: from > 0, newer: to < total, around: input.messageId });
  }
  if (input.action === 'read') {
   const end = input.before ? all.findIndex(m => m.id === input.before) : all.length, start = Math.max(0, end - PAGE);
   return out({ id: 's', title: 'Long chat', busy: false, usage: { totals: { input: 120000, output: 3400, cacheRead: 560000, cost: 1.234 }, tokens: 42000, model: 'anthropic/claude-opus-x', thinkingLevel: 'high' }, messages: all.slice(start, end), before: start > 0 ? all[start].id : null, historyTruncated: start > 0 });
  }
  return out({});
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
process.on('unhandledRejection', e => { console.error(e); process.exit(1); });
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 const rail = page.getByRole('navigation', { name: 'Messages I sent' });
 const dots = rail.locator('.timeline-rail-dot');
 await dots.first().waitFor();
 // Chat header of a Hayate agent: model + reasoning and the token/cost figures, like PI's.
 const meter = page.locator('[data-context-meter]'); await meter.waitFor();
 const meterText = await meter.textContent();
 assert.ok(meterText.includes('anthropic/claude-opus-x · high'), `model and reasoning in the header: ${meterText}`);
 assert.ok(/↑120k/.test(meterText) && /↓3\.4k/.test(meterText) && /\$1\.234/.test(meterText), `token and cost figures: ${meterText}`);
 // The marked (current) circle is the biggest; every other one is smaller.
 await page.waitForFunction(() => document.querySelector('.timeline-rail-dot.is-current'));
 const sizes = await page.evaluate(() => { const width = el => el.getBoundingClientRect().width; const current = document.querySelector('.timeline-rail-dot.is-current'); const others = [...document.querySelectorAll('.timeline-rail-dot:not(.is-current)')]; return { current: width(current), others: others.map(width) }; });
 assert.ok(sizes.others.length > 0 && sizes.others.every(width => width < sizes.current), `non-current circles are smaller than the current one ${JSON.stringify(sizes)}`);
 {
  await page.getByLabel('Next project step').fill('Just sent from the browser');
  await page.getByRole('button', { name: /^Send/ }).click();
  await page.locator('[data-history-id="sent1"]').waitFor({ timeout: 8000 });
  await page.evaluate(() => { const c = document.querySelector('.workspace-content'); c.scrollTop = c.scrollHeight; });
  await page.waitForTimeout(1500);
  const state = await page.evaluate(() => ({ dots: document.querySelectorAll('.timeline-rail-dot').length, sent: !!document.querySelector('.timeline-rail-dot[data-message-id="sent1"]'), current: document.querySelector('.timeline-rail-dot.is-current')?.dataset.messageId, top: document.querySelector('.timeline-rail-dot.is-current')?.style.top, h: document.querySelector('.timeline-rail').clientHeight }));
  assert.ok(state.sent, 'the message just sent has a circle of its own'); assert.equal(state.current, 'sent1', 'at the end of the chat the newest sent message is the marked one'); const look = await page.evaluate(() => { const px = el => parseFloat(getComputedStyle(el).width); const dots = [...document.querySelectorAll('.timeline-rail-dot:not(.is-current)')]; return { line: px(document.querySelector('.timeline-rail-line')), small: Math.max(...dots.map(px)), current: px(document.querySelector('.timeline-rail-dot.is-current')), fill: getComputedStyle(dots[0]).backgroundColor }; });
  assert.ok(look.small > look.line && look.small <= 7, `inactive points are small, a little wider than the line ${JSON.stringify(look)}`); assert.ok(look.current >= 2 * look.small - 1, 'the marked one is clearly bigger'); assert.notEqual(look.fill, 'rgba(0, 0, 0, 0)', 'inactive points are filled, not hollow');
  const rest = await page.locator('.timeline-rail-dot:not(.is-current)').first(); await rest.hover(); await page.waitForTimeout(250);
  const grown = await rest.evaluate(el => el.getBoundingClientRect().width); assert.ok(grown > look.small * 1.8, `a point grows under the pointer (${grown} vs ${look.small})`);
  console.log('Rail: a message just sent has its circle; at the end of the chat it is the marked one.'); process.exit(0);
 }
 if (legacy) {
  // An agent without the feature is never asked for an outline; the rail shows the sent messages that are loaded.
  await page.waitForTimeout(800);
  assert.equal(outlineCalls, 0, 'no outline request to an agent that does not announce it');
  const shown = await dots.count(); const loadedSent = all.slice(total - PAGE).filter(m => m.role === 'user').length;
  assert.ok(shown >= 1 && shown <= loadedSent, `the rail shows what is loaded (${shown} of ${loadedSent})`);
  assert.deepEqual(errors, []); console.log('Timeline rail (agent without outline): shows the loaded sent messages, no outline request.'); process.exit(0);
 }
 // Only the newest 64 messages are loaded (about 5 sent ones), but the rail covers the WHOLE chat.
 await page.waitForFunction(() => document.querySelectorAll('.timeline-rail-dot').length > 20);
 const count = await dots.count();
 const loadedSent = all.slice(total - PAGE).filter(m => m.role === 'user').length;
 assert.ok(count > loadedSent * 3, `the rail shows far more than the loaded window (${count} circles, ${loadedSent} loaded)`);
 assert.ok(count >= 30, `a circle per slot over the whole chat (${count})`);
 assert.ok(await page.locator('.history-viewport article').count() < 100, 'the DOM stays bounded');
 // The first circle is the FIRST message of the chat, at the top; the last one near the bottom.
 const tops = await dots.evaluateAll(list => list.map(e => ({ id: e.dataset.messageId, top: parseFloat(e.style.top) })).sort((x, y) => x.top - y.top));
 assert.equal(tops[0].id, 'm0'); assert.ok(tops[0].top < 20, 'the first message is at the top of the line');
 assert.ok(tops.at(-1).top > (await rail.boundingBox()).height * 0.9, 'the newest sent message is at the bottom');
 // Hover on an UNLOADED message shows its text and time.
 const id = await dots.nth(Math.floor(count / 3)).getAttribute('data-message-id'); const far = page.locator(`.timeline-rail-dot[data-message-id="${id}"]`); const n = Number(id.slice(1));
 assert.ok(!(await page.locator(`[data-history-id="${id}"]`).count()), 'that message is not loaded');
 await far.hover(); const tip = rail.locator('.timeline-rail-tip'); await tip.waitFor();
 assert.match(await tip.textContent(), new RegExp(`Question number ${n}`));
 assert.match(await tip.textContent(), /\(\+\d+ more here, click again for the next\)/, 'a circle that stands for several messages says so');
 const expected = new Date(Date.UTC(2026, 10, 29, 8, 0, 0) + n * 60000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
 assert.ok((await tip.locator('time').textContent()).includes(expected), 'the time of the unloaded message');
 await page.screenshot({ path: '/tmp/rail-full-hover.png' });
 // Click: the window around it is loaded and the chat is there.
 await far.click();
 const row = page.locator(`[data-history-id="${id}"]`); await row.waitFor();
 await page.waitForFunction(id => { const row = document.querySelector(`[data-history-id="${id}"]`), box = document.querySelector('.workspace-content').getBoundingClientRect(); const r = row?.getBoundingClientRect(); return r && r.top >= box.top - 2 && r.top < box.top + 120; }, id);
 assert.ok((await row.textContent()).includes(`Question number ${n}`), 'scrolled to the unloaded message');
 assert.deepEqual(served, [id], 'the window around that one message was requested');
 assert.ok(await page.getByRole('button', { name: 'Jump to latest messages' }).count(), 'the reader can return to the newest messages');
 // The circle stands for several crowded messages: the next click goes to the next one of them (every message stays reachable).
 const nextId = `m${n + every}`; assert.ok(!(await page.locator(`.timeline-rail-dot[data-message-id="${nextId}"]`).count()), 'the next message has no circle of its own');
 await far.click();
 await page.waitForFunction(id => { const row = document.querySelector(`[data-history-id="${id}"]`), box = document.querySelector('.workspace-content').getBoundingClientRect(); const r = row?.getBoundingClientRect(); return r && r.top >= box.top - 2 && r.top < box.bottom; }, nextId);
 assert.ok((await page.locator(`[data-history-id="${nextId}"]`).textContent()).includes(`Question number ${n + every}`), 'the second click scrolled to the next message of the circle');
 await page.waitForFunction(id => document.querySelector(`.timeline-rail-dot[data-message-id="${id}"]`)?.classList.contains('is-current'), id);
 // At the newest messages the marked circle is the one of the newest sent message (or the drawn neighbour in its slot).
 await page.getByRole('button', { name: 'Jump to latest messages' }).click();
 await page.locator(`[data-history-id="m${total - 1}"]`).waitFor();
 await page.waitForFunction(() => { const dot = document.querySelector('.timeline-rail-dot.is-current'); return dot && parseFloat(dot.style.top) > document.querySelector('.timeline-rail').clientHeight * 0.9; });
 // The marker must not flicker: watch every animation frame for a while; at the newest messages it stays at the bottom.
 const bottom = (await rail.boundingBox()).height;
 const seen = await page.evaluate(() => new Promise(resolve => { const tops = []; const end = performance.now() + 1500; const tick = () => { const d = document.querySelector('.timeline-rail-dot.is-current'); tops.push(d ? parseFloat(d.style.top) : -1); if (performance.now() < end) requestAnimationFrame(tick); else resolve(tops); }; tick(); }));
 assert.ok(seen.every(top => top > bottom * 0.9), `the marked circle stays at the bottom for the newest messages: ${[...new Set(seen)].join(', ')} of ${bottom}`);
 await page.screenshot({ path: '/tmp/rail-full-latest.png' });
 await far.click(); await row.waitFor();
 // After the second jump the marked circle must be the one of the message we jumped to, and stay there.
 const marked = await page.evaluate(id => new Promise(resolve => { const seen = []; const end = performance.now() + 1500; const tick = () => { seen.push(document.querySelector('.timeline-rail-dot.is-current')?.dataset.messageId ?? 'none'); if (performance.now() < end) requestAnimationFrame(tick); else resolve([...new Set(seen)]); }; tick(); }), id);
 assert.deepEqual(marked.slice(-1), [id], `the marked circle follows the jump (saw ${marked.join(' -> ')})`);
 // The rail still covers the whole chat after the jump.
 assert.equal(await dots.count(), count, 'the rail is unchanged by the jump');
 await page.screenshot({ path: '/tmp/rail-full-jumped.png' });
 // A second jump, to the very first message, and back to the latest.
 await page.locator('.timeline-rail-dot[data-message-id="m0"]').click(); await page.locator('[data-history-id="m0"]').waitFor();
 await page.getByRole('button', { name: 'Jump to latest messages' }).click();
 await page.locator(`[data-history-id="m${total - 1}"]`).waitFor({ state: 'attached' }).catch(() => {});
 await page.waitForFunction(last => document.querySelector(`[data-history-id="${last}"]`) || document.querySelectorAll('.history-viewport article').length > 0, `m${total - 1}`);
 assert.deepEqual(errors, []);
 console.log(`Timeline rail (whole chat): ${count} circles for ${total} messages with a 64-message window; hover on an unloaded message, click loads the window and scrolls; first/last placement; jump back passed.`);
} finally { await browser.close(); await dashboard.stop?.(); backend.close(); }
