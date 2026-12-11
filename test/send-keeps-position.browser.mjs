import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Sending a message in an open chat: the view stays at the end (the sent message, then the answer arrives under it),
// the timeline rail keeps ALL its circles and marks the sent message. The chat is not opened anew by the send.
const total = 600, every = 12;
const mk = i => ({ id: `m${i}`, role: i % every === 0 ? 'user' : i % 3 === 1 ? 'assistant' : 'toolResult', text: i % every === 0 ? `Question number ${i}` : `Output ${i}. `.repeat(20), timestamp: Date.UTC(2026, 10, 29, 8, 0, 0) + i * 60000 });
const all = Array.from({ length: total }, (_, i) => mk(i));
let reads = 0, outlines = 0, working = false;
let releaseDiscovery, releasePostSendRead;
const discoveryGate = new Promise(resolve => { releaseDiscovery = resolve; });
const postSendReadGate = new Promise(resolve => { releasePostSendRead = resolve; });
let workspaceReads = 0, streamLists = 0, sendCompleted = false;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') { workspaceReads++; return out({ agent: 'Central', projects: [], streams: [], settings: {} }); }
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') { await discoveryGate; return out({ projects: [], features: [] }); }
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') { streamLists++; return out({ streams: [{ id: 's', title: 'Long chat', projectId: null }], features: ['timeline-outline-v1'] }); }
  if (input.action === 'send') {
   const at = Date.UTC(2026, 10, 29, 8, 0, 0) + all.length * 60000; await new Promise(resolve => setTimeout(resolve, 600));
   all.push({ id: 'sent1', role: 'user', text: 'Just sent from the browser', timestamp: at }); working = true;
   setTimeout(() => { all.push({ id: 'tool1', role: 'toolResult', text: 'x'.repeat(2500), timestamp: at + 1000 }, { id: 'sent1-answer', role: 'assistant', text: 'Answer paragraph\n\n'.repeat(30), timestamp: at + 2000 }); working = false; }, 2500);
   sendCompleted = true;
   return out({ accepted: true });
  }
  if (input.action === 'outline') { outlines++; return out({ marks: all.flatMap((m, index) => m.role === 'user' ? [{ id: m.id, at: m.timestamp, index, text: m.text }] : []), total: all.length, truncated: false }); }
  if (input.action === 'read') {
   if (sendCompleted) await postSendReadGate;
   reads++; const end = input.before ? all.findIndex(m => m.id === input.before) : all.length, start = Math.max(0, end - 64);
   return out({ id: 's', title: 'Long chat', busy: working, messages: all.slice(start, end), before: start > 0 ? all[start].id : null });
  }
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
 await page.locator('.workspace-agent-heading').filter({ hasText: 'Hayate agent' }).first().waitFor({ timeout: 5000 });
 assert.equal(workspaceReads, 1, 'workspace state is read once on boot');
 releaseDiscovery();
 await page.getByRole('button', { name: 'Long chat', exact: true }).first().click();
 await page.waitForFunction(() => document.querySelectorAll('.timeline-rail-dot').length >= 20);
 const dotsBefore = await page.locator('.timeline-rail-dot').count();
 const scroller = page.locator('.workspace-content');
 // The reader is somewhere in the middle of the end region (NOT at the very end) when sending.
 await scroller.evaluate(c => { c.scrollTop = c.scrollHeight; }); await page.waitForTimeout(400);
 await scroller.evaluate(c => { c.scrollTop -= 700; }); await page.waitForTimeout(400);
 await page.evaluate(() => { window.__log = []; const c = document.querySelector('.workspace-content'); const t0 = performance.now(); const tick = () => { window.__log.push({ t: performance.now() - t0, dots: document.querySelectorAll('.timeline-rail-dot').length, away: c.scrollHeight - c.scrollTop - c.clientHeight }); if (performance.now() - t0 < 6500) requestAnimationFrame(tick); }; tick(); });
 const readsBefore = reads, outlinesBefore = outlines, streamListsBefore = streamLists;
 await page.getByLabel('Next project step').fill('Just sent from the browser');
 await page.getByRole('button', { name: /^Send/ }).click();
 await page.waitForFunction(() => {
  const form = document.querySelector('.bui-composer:not([hidden])');
  const submit = form?.querySelector('button[type=submit]'), field = form?.querySelector('textarea');
  return submit && field && !submit.disabled && field.value === '';
 }, null, { timeout: 5000 });
 assert.ok(sendCompleted, 'the composer unlocks after acceptance, not before');
 assert.equal(streamLists, streamListsBefore, 'sending to an open chat does not reload the agent sidebar');
 releasePostSendRead();
 await page.locator('[data-history-id="sent1"]').waitFor({ timeout: 8000 });
 // The sent message is on screen as soon as it is in the chat.
 const where = await page.evaluate(() => { const box = document.querySelector('.workspace-content').getBoundingClientRect(), r = document.querySelector('[data-history-id="sent1"]').getBoundingClientRect(); return { top: r.top - box.top, bottom: box.bottom - r.bottom }; });
 assert.ok(where.top >= -2 && where.bottom >= -2, `the sent message is inside the view ${JSON.stringify(where)}`);
 // The answer arrives under it and the view follows it.
 await page.locator('[data-history-id="sent1-answer"]').waitFor({ timeout: 8000 }); await page.waitForTimeout(1200);
 const away = await scroller.evaluate(c => c.scrollHeight - c.scrollTop - c.clientHeight);
 assert.ok(away < 70, `the view follows the answer to the end (${Math.round(away)}px from the end)`);
 await page.waitForTimeout(3000);
 const log = await page.evaluate(() => window.__log);
 assert.ok(log.every(row => row.dots >= dotsBefore), `the rail never loses circles during the send: min ${Math.min(...log.map(row => row.dots))} of ${dotsBefore}`);
 assert.equal(outlines, outlinesBefore, 'the outline is kept, not read again for the send');
 await page.waitForFunction(() => document.querySelector('.timeline-rail-dot.is-current')?.dataset.messageId === 'sent1', null, { timeout: 8000 });
 assert.equal(await page.locator('.timeline-rail-dot[data-message-id="sent1"]').count(), 1, 'the sent message has its circle');
 assert.deepEqual(errors, []);
 console.log('Send: the view stays at the end, follows the answer, the rail keeps its circles and marks the sent message.');
} catch (error) { console.error(error); process.exitCode = 1; } finally {
 releaseDiscovery(); releasePostSendRead(); await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
