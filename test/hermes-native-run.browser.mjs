// Chromium replay of actual remote observations. NOT live transport/enrollment acceptance.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { createProjection } from '../hermes-adapter/projection.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { createRunEventProjection } from '../hermes-adapter/run-events.mjs';
const fixture = JSON.parse(await readFile(new URL('./fixtures/hermes-kalliope-native-run.json', import.meta.url), 'utf8'));
const projection = createProjection(createEventLog());
const observer = createRunEventProjection({ projection, sessionId: fixture.session_id, runId: fixture.run_id, title: 'Kalliope actual native run' });
for (const event of fixture.events) observer.ingest(event);
const id = fixture.session_id, features = ['session-bindings-v1', 'work-list-v1', 'work-step-v1'];
let selected = false;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'native-replay', name: 'Kalliope native observation replay', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/native-replay/')) {
  let input, capability;
  if (req.method === 'GET') { const url = new URL(req.url, 'http://fixture'); capability = url.searchParams.get('capability'); input = JSON.parse(url.searchParams.get('input')); }
  else { let raw = ''; for await (const chunk of req) raw += chunk; ({ capability, input } = JSON.parse(raw)); }
  if (capability === 'projects') return out({ projects: [], features });
  if (capability === 'streams') return out({ streams: selected ? [{ id, title: 'Kalliope actual native run', projectId: null }] : [], features });
  if (capability === 'activity') return out({ streams: [], features });
  if (input.action === 'sessions') {
   if (input.operation === 'set') { selected = true; return out({ updated: true }); }
   if (input.operation === 'preview') return out({ messages: [] });
   return out({ sessions: [{ id, name: 'Kalliope actual native run', busy: false, chatStatus: 'unselected', canRename: false }] });
  }
  if (input.action === 'read') return out({ id, title: 'Kalliope actual native run', projectId: null, busy: false, messages: [{ id: 'native-final', role: 'assistant', text: projection.get(id).finalOutput }], dialogs: [] });
  if (input.action === 'work') return out(projection.work(id));
  if (input.action === 'work-step') return out(projection.step(id, input.callId));
  if (input.action === 'changes') return out({ events: [], head: 0 });
  if (input.action === 'dashboard-tools') return out({ tools: [] });
  res.statusCode = 409; return out({ error: 'Read-only replay; execution controls unavailable' });
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 res.statusCode = 404; out({});
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
let browser;
try {
 browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1400, height: 900 } }); const errors = []; page.on('pageerror', e => errors.push(e.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Actions for agent Kalliope native observation replay', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Select sessions…', exact: true }).click();
 await page.getByRole('dialog').getByRole('button', { name: 'Open as chat' }).click();
 // A replayed native run is not confirmed live (its cards are `open`, not `active`), so the Agents panel files them under the folded "Past runs".
 const past = page.locator('details.work-panel-accordion').filter({ has: page.locator('summary', { hasText: 'Past runs' }) });
 await past.locator('summary').waitFor(); if (!await past.evaluate(node => node.open)) await past.locator('summary').click();
 const main = page.locator('.work-card[data-work-id="main"]'); await main.waitFor();
 assert.match(await main.textContent(), /Run harmless terminal command/);
 assert.equal(await main.locator('.work-task-label').count(), 2);
 for (const child of ['sa-0-bc47b725', 'sa-1-9e6bdf60']) {
  const card = page.locator(`.work-card[data-work-id="${child}"]`); await card.waitFor();
  assert.match(await card.textContent(), /Compute [23]\+[34] mentally/);
 }
 assert.equal(await page.locator('.work-card[data-work-id="tools"] .work-task-label').count(), 5);
 assert.deepEqual(errors, []);
 console.log('Actual kalliope event replay renders main, native open todo plan, five tools and two real children in Chromium; not live WebUI E2E');
} finally { await browser?.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
