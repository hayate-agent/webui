// Real browser + actual native-runs connector service; only the native HTTP API is a fixture.
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDashboard } from '../server/server.mjs';
import { createRunsService } from '../hermes-adapter/runs-service.mjs';

const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-rename-'));
const sessions = new Map([['shared', { id: 'shared', title: 'Imported read-only history' }]]);
const mutations = [];
const userRows = [];
let nativeStatus = 'completed', nativeRow, generation = 0, admittedStatus;
const api = {
 async json(method, route, body) {
  if (route === '/v1/capabilities') return { features: { runs_idempotency: { durable: true }, ...Object.fromEntries(['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'run_steer', 'run_approval_response', 'session_resources'].map(k => [k, true])) } };
  if (route === '/api/sessions') { sessions.set(body.id, { ...body }); return { session: sessions.get(body.id) }; }
  if (route.includes('/messages?')) return { data: [{ id: 1, role: 'assistant', content: 'Hermes answer', timestamp: 1796300000 }, ...userRows] };
  if (route === '/v1/runs') { mutations.push({ method, route, body }); if (admittedStatus) nativeStatus = admittedStatus; return { run_id: 'run_' + (++generation).toString(16).padStart(32, '0'), status: 'queued' }; }
  if (route.startsWith('/v1/runs/')) return { run_id: route.split('/').at(-1), status: nativeStatus, user_row_id: nativeRow };
  const row = sessions.get(route.split('/')[3]);
  if (method === 'PATCH') { mutations.push({ method, route, body }); Object.assign(row, body); }
  return { session: row };
 },
 async events() {},
 async stop() {},
};
const service = await createRunsService({ api, directory: home, sharedSessions: ['shared'], nativeUrl: 'http://127.0.0.1:8642/p/test' });
const created = await service.dispatch('streams', { action: 'create', idempotencyKey: randomUUID(), title: 'Hermes original' });
const refreshStarted = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
const clients = new Set(), reactionRequests = [];
let holdFirstReset = true, holdRefresh = false;
const unsubscribe = service.log.subscribe(envelope => {
 if (holdFirstReset && envelope.session === created.id && envelope.kind === 'history.reset') {
  holdFirstReset = false;
  holdRefresh = true;
 }
 for (const ws of clients) ws.send(JSON.stringify({ type: 'event', agentId: 'hermes', envelope }));
});
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-stream-v1': 1 });
 if (req.url === '/api/workspace/state') return out({ projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'hermes', name: 'Hermes host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/hermes/')) {
  let input, capability;
  if (req.method === 'GET') { const url = new URL(req.url, 'http://fixture'); capability = url.searchParams.get('capability'); input = JSON.parse(url.searchParams.get('input')); }
  else { let raw = ''; for await (const chunk of req) raw += chunk; ({ capability, input } = JSON.parse(raw)); }
  try {
   if (input.action === 'react') reactionRequests.push(input);
   const firstThumb = holdFirstReset && input.action === 'react' && input.emoji === '👍';
   if (holdRefresh && input.action === 'read' && input.streamId === created.id && !input.before) {
    holdRefresh = false;
    refreshStarted.resolve();
    await releaseRefresh.promise;
   }
   const result = await service.dispatch(capability, input, randomUUID());
   if (firstThumb) await refreshStarted.promise; // Deliver the acknowledgement after the reset, before its history page.
   return out(result);
  } catch { res.statusCode = 409; return out({ error: 'Request refused' }); }
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 res.statusCode = 404; out({});
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => { clients.add(ws); ws.once('close', () => clients.delete(ws)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
let browser;
try {
 browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
 const errors = []; page.on('pageerror', e => errors.push(e.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Actions for agent Hermes host', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Select sessions…', exact: true }).click();
 const picker = page.getByRole('dialog'); await picker.getByLabel('Search sessions').waitFor();
 await picker.locator('section').filter({ hasText: 'Hermes original' }).getByRole('button', { name: 'Go to chat' }).click();
 const row = page.locator('article[data-message-id="1"]');
 await row.waitFor();
 const choose = async emoji => { await row.hover(); await row.locator('[data-message-action=react]').click(); await row.locator(`[data-reaction-choice="${emoji}"]`).click(); };
 const thumb = row.locator('[data-message-reaction="👍"]');
 const notice = page.locator('.workspace-error:not([hidden])');
 try {
  await choose('👍');
  await thumb.or(notice).first().waitFor({ timeout: 8000 });
  assert.equal(await notice.count(), 0, `the reaction must not throw during history reload: ${await notice.allTextContents()}`);
  assert.equal(await thumb.count(), 1, 'show the saved thumbs-up before the replacement history page arrives');
  assert.deepEqual(reactionRequests, [{ action: 'react', streamId: created.id, messageId: '1', emoji: '👍' }], 'one click sends one mutation to the intended message');
  assert.equal(mutations.length, 0, 'ack never submits native work');
 } finally { releaseRefresh.resolve(); }
 const refreshed = await service.dispatch('messages', { action: 'read', streamId: created.id }, randomUUID());
 assert.ok(refreshed.messages[0].reactions.some(reaction => reaction.emoji === '👍'), 'the adapter persisted the acknowledgement');
 await page.reload();
 await page.getByRole('button', { name: 'Hermes original', exact: true }).click();
 await thumb.waitFor();
 const wakeResponse = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/workspace/agents/hermes/request') && response.request().postDataJSON()?.input?.emoji === '🤔');
 await choose('🤔'); await row.locator('[data-message-reaction="🤔"]').waitFor();
 assert.deepEqual(await (await wakeResponse).json().then(({ reacted, woke }) => ({ reacted, woke })), { reacted: true, woke: true });
 assert.equal(mutations.length, 1); assert.equal(mutations[0].route, '/v1/runs');
 assert.equal(mutations[0].body.session_id, created.id);
 assert.match(mutations[0].body.input, /Reaction 🤔 on your message: "Hermes answer"/);
 await row.locator('[data-message-reaction="🤔"]').click();
 await row.locator('[data-message-reaction="🤔"]').waitFor({ state: 'detached' });
 assert.equal(mutations.length, 1, 'removing never wakes');
 await thumb.click(); await thumb.waitFor({ state: 'detached' });
 assert.equal(mutations.length, 1, 'adding or removing a thumbs-up never wakes the agent');
 nativeStatus = 'completed';
 // The new native run stays queued until the test advances it; otherwise a fast history read
 // already reports the previous terminal status and the accepted badge is never observable.
 admittedStatus = 'queued';
 const prompt = 'Verify the status belongs to this Hermes message';
 await page.getByLabel('Next project step').fill(prompt);
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 const submitted = page.getByRole('article').filter({ hasText: prompt });
 await submitted.locator('[data-message-status="accepted"]').waitFor();
 assert.equal(mutations.length, 2, 'the prompt was only submitted once');
 nativeStatus = 'running';
 // No SSE or hand-injected reset: the connector observes scoped native status.
 const processing = submitted.getByRole('img', { name: 'Der Agent verarbeitet die Nachricht' });
 await processing.waitFor();
 assert.equal(await processing.getAttribute('title'), 'Der Agent verarbeitet die Nachricht');
 await page.reload();
 await page.getByRole('button', { name: 'Hermes original', exact: true }).click();
 await processing.waitFor(); // submission receipt survives even before the transcript has a row
 nativeRow = 2;
 userRows.push({ id: 2, role: 'user', content: prompt, timestamp: Date.now() / 1000 });
 nativeStatus = 'completed';
 await submitted.locator('[data-message-status="completed"]').waitFor();
 assert.equal(await submitted.count(), 1, 'native row replaces the optimistic message');
 await page.reload();
 await page.getByRole('button', { name: 'Hermes original', exact: true }).click();
 await submitted.locator('[data-message-status="completed"]').waitFor();
 assert.equal(await notice.count(), 0);
 assert.deepEqual(errors, []);
 console.log('Hermes reactions and delivery status: durable ack, one native wake, removal and native status transitions passed.');
} finally { refreshStarted.resolve(); releaseRefresh.resolve(); unsubscribe(); await browser?.close(); wss.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); await service.stop(); await rm(home, { recursive: true, force: true }); }
