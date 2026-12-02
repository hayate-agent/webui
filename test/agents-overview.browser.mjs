// Agents panel: a finished run shows WHEN it ended; "+N older" opens an overview of ALL finished runs (newest first) and a click opens the run;
// only the main thread carries the star (a subagent does not).
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const base = new Date(); base.setHours(12, 0, 0, 0);
const at = minutes => base.getTime() - minutes * 60000;
const finished = Array.from({ length: 10 }, (_, i) => ({ id: `run-${i}`, source: i % 4 === 3 ? 'subagent' : 'main', state: 'returned', goal: `Finished ${i}`, updatedAt: at(i * 30), hiddenTasks: 0, tasks: [{ id: 't', label: `step ${i}`, state: 'completed' }] }));
const records = [
  { id: 'turn', source: 'turn', state: 'active', goal: 'Now', updatedAt: at(-1), hiddenTasks: 0, tasks: [{ id: 'a', label: 'bash: ls', state: 'running' }] },
  { id: 'sub', source: 'subagent', state: 'active', goal: 'Helper', updatedAt: at(-1), hiddenTasks: 0, tasks: [] },
  ...finished,
];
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
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Arbeits-Chat', projectId: null }], features: ['work-list-v1'] });
  if (input.action === 'work') return out({ records, total: records.length });
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
 const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Arbeits-Chat', exact: true }).first().click();
 const panel = page.locator('.work-panel'); await panel.waitFor({ state: 'visible', timeout: 8000 });
 await panel.locator('.work-card[data-work-id="turn"]').waitFor();
 // Only the main thread has the star.
 assert.equal(await panel.locator('.work-card[data-work-id="turn"] .work-card-role').count(), 1, 'the turn carries the star');
 assert.equal(await panel.locator('.work-card[data-work-id="sub"] .work-card-role').count(), 0, 'a subagent does not');
 assert.equal(await panel.locator('.work-card:not([data-state="returned"]) .work-card-role').count(), 1, 'exactly one starred running card');
 // Finished runs show when they ended; running ones show no time.
 const cards = panel.locator('.work-card[data-state="returned"]'); assert.equal(await cards.count(), 3, 'three finished runs inline');
 const times = await cards.locator('time.work-card-time').allTextContents(); assert.equal(times.length, 3); assert.deepEqual(times.map(text => text.replace(/\D+/g, ':').replace(/^:|:$/g, '')), ['12:00', '11:30', '11:00'], 'the end time of each finished run (any locale format)');
 assert.equal(await panel.locator('.work-card[data-state="active"] time').count(), 0, 'a running card has no end time');
 // +N older opens the overview with ALL finished runs (7 more than the 3 shown -> 10), newest first.
 const older = panel.locator('[data-work-older]'); assert.equal((await older.textContent()).trim(), '+7 older');
 await older.click();
 const dialog = page.getByRole('dialog'); await dialog.waitFor({ state: 'visible', timeout: 4000 });
 const items = dialog.locator('.work-history-item'); assert.equal(await items.count(), 10, 'every finished run is reachable');
 assert.deepEqual(await items.evaluateAll(list => list.map(item => item.dataset.workId)), finished.map(run => run.id), 'newest first');
 assert.match(await items.nth(0).locator('.work-history-meta').textContent(), /^12:00.* · finished · /);
 assert.match(await items.nth(9).locator('.work-history-meta').textContent(), /\d\d:\d\d/);
 // A click opens that run's details.
 await items.nth(8).click();
 const detail = page.getByRole('dialog'); await detail.getByText('Finished 8').first().waitFor({ timeout: 4000 });
 assert.equal(await page.locator('.work-history-item').count(), 0, 'the overview closed');
 assert.deepEqual(errors, []); console.log('Agents overview: end times, older runs overview, one star');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
