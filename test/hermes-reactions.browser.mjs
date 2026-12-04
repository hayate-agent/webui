// Real browser + actual native-runs connector service; only the native HTTP API is a fixture.
import { chromium } from 'playwright';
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
const api = {
 async json(method, route, body) {
  if (route === '/v1/capabilities') return { features: { runs_idempotency: { durable: true }, ...Object.fromEntries(['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'run_steer', 'run_approval_response', 'session_resources'].map(k => [k, true])) } };
  if (route === '/api/sessions') { sessions.set(body.id, { ...body }); return { session: sessions.get(body.id) }; }
  if (route.includes('/messages?')) return { data: [{ id: 1, role: 'assistant', content: 'Hermes answer', timestamp: 1796300000 }] };
  if (route === '/v1/runs') { mutations.push({ method, route, body }); return { run_id: 'run_' + 'a'.repeat(32), status: 'queued' }; }
  if (route.startsWith('/v1/runs/')) return { run_id: 'run_' + 'a'.repeat(32), status: 'completed' };
  const row = sessions.get(route.split('/')[3]);
  if (method === 'PATCH') { mutations.push({ method, route, body }); Object.assign(row, body); }
  return { session: row };
 },
 async events() {},
 async stop() {},
};
const service = await createRunsService({ api, directory: home, sharedSessions: ['shared'], nativeUrl: 'http://127.0.0.1:8642/p/test' });
const created = await service.dispatch('streams', { action: 'create', idempotencyKey: randomUUID(), title: 'Hermes original' });
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
 if (req.url === '/api/workspace/state') return out({ projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'hermes', name: 'Hermes host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/hermes/')) {
  let input, capability;
  if (req.method === 'GET') { const url = new URL(req.url, 'http://fixture'); capability = url.searchParams.get('capability'); input = JSON.parse(url.searchParams.get('input')); }
  else { let raw = ''; for await (const chunk of req) raw += chunk; ({ capability, input } = JSON.parse(raw)); }
  try { return out(await service.dispatch(capability, input, randomUUID())); }
  catch { res.statusCode = 409; return out({ error: 'Request refused' }); }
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
 await choose('👍'); await row.locator('[data-message-reaction="👍"]').waitFor();
 assert.equal(mutations.length, 0, 'ack never submits native work');
 await page.reload();
 await page.getByRole('button', { name: 'Hermes original', exact: true }).click();
 await row.locator('[data-message-reaction="👍"]').waitFor();
 await choose('🤔'); await row.locator('[data-message-reaction="🤔"]').waitFor();
 assert.equal(mutations.length, 1); assert.equal(mutations[0].route, '/v1/runs');
 assert.equal(mutations[0].body.session_id, created.id);
 assert.match(mutations[0].body.input, /Reaction 🤔 on your message: "Hermes answer"/);
 await row.locator('[data-message-reaction="🤔"]').click();
 await row.locator('[data-message-reaction="🤔"]').waitFor({ state: 'detached' });
 assert.equal(mutations.length, 1, 'removing never wakes');
 assert.deepEqual(errors, []);
 console.log('Hermes reactions: actual connector + browser picker, durable ack, one native wake and remove passed.');
} finally { await browser?.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); await service.stop(); await rm(home, { recursive: true, force: true }); }
