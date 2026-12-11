// Real browser → presentation gateway → neutral service contract. Hermes inference is a fixture.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDashboard } from '../server/server.mjs';
import { createHermesService } from '../hermes-adapter/service.mjs';

const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-browser-')), root = path.join(home, 'work'); await mkdir(root);
class Gateway extends EventEmitter {
 ready = true; profileId = 'p'; calls = [];
 contract = { capabilities: ['session-transcript-v1'], session_create: { sources: ['tui'], parameters: ['request_id', 'source', 'cwd'] } };
 async request(method, params) {
  this.calls.push({ method, params });
  if (method === 'session.list') return { sessions: [
   { session_id: 'native', title: 'Hermes native session', running: true },
   { session_id: 'blank', title: '', running: false },
   { session_id: 'whitespace', title: ' \t ', running: false },
  ] };
  if (method === 'session.resume') return { session_id: 'native', running: true, execution_generation: 9, replay_epoch: 'native-e', last_sequence: 0, pending: [], prompts: [{ kind: 'approval', prompt_id: 'approval', execution_generation: 9, choices: ['once', 'deny'], command: 'Confirm test operation' }], info: { title: 'Hermes native session', model: 'main-model' }, todo_state: { todos: [{ id: 'todo', content: 'Implement Hermes integration', status: 'in_progress' }] } };
  if (method === 'session.transcript') return { rows: [{ row_id: 1, role: 'user', content: 'Implement it' }, { row_id: 2, role: 'assistant', content: 'I am working on it.' }], next_cursor: null };
  if (method === 'subagent.list') return { subagents: [{ subagent_id: 'worker1', status: 'running', goal: 'Inspect the protocol', model: 'worker-model' }, { subagent_id: 'worker2', status: 'running', goal: 'Verify tests', model: 'test-model' }] };
  if (method === 'slash.exec') return params.command === 'prefill' ? { type: 'prefill', message: '/prefill', output: 'Native prefill ready' } : { output: 'Native slash executed in Hermes' };
  if (method === 'session.control.read') return { control: { goal: { title: 'Implement native Hermes' } } };
  return {};
 }
 async stop() { this.ready = false; }
}
const gateway = new Gateway();
const service = await createHermesService({ gateway, directory: path.join(home, 'state'), roots: [root], sharedSessions: ['native', 'blank', 'whitespace'] });
for (const sessionId of ['blank', 'whitespace']) {
 await service.dispatch('messages', { action: 'sessions', operation: 'set', sessionId, status: 'active' });
}
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'hermes', name: 'Hermes host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url.startsWith('/api/workspace/agents/hermes/')) {
  let input, capability;
  if (req.method === 'GET') { const url = new URL(req.url, 'http://fixture'); capability = url.searchParams.get('capability'); input = JSON.parse(url.searchParams.get('input')); }
  else { let raw = ''; for await (const chunk of req) raw += chunk; ({ capability, input } = JSON.parse(raw)); }
  try { return out(await service.dispatch(capability, input, randomUUID())); }
  catch { res.statusCode = 409; return out({ error: 'Hermes request refused' }); }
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
 await page.getByRole('button', { name: 'Actions for agent Hermes host', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Select sessions…', exact: true }).click();
 const picker = page.getByRole('dialog'); await picker.getByLabel('Search sessions').waitFor();
 assert.equal(await picker.getByRole('button', { name: 'Rename session' }).count(), 0);
 await picker.getByRole('button', { name: 'Open as chat' }).click();
 const sidebarRows = page.locator('.workspace-agent-group[data-agent-id="hermes"] .workspace-stream-row');
 await sidebarRows.filter({ has: page.getByRole('button', { name: 'Hermes native session', exact: true }) }).waitFor();
 assert.deepEqual(await sidebarRows.evaluateAll(rows => rows.map(row => row.dataset.streamId)), ['native']);
 const { sessions } = await service.dispatch('messages', { action: 'sessions', operation: 'list' });
 assert.deepEqual(sessions.filter(row => row.id !== 'native').map(row => [row.id, row.chatStatus]), [['blank', 'active'], ['whitespace', 'active']], 'sidebar filtering does not unbind idle sessions');
 await page.locator('.work-panel').waitFor({ state: 'visible' });
 await page.locator('.work-card[data-work-id="worker2"]').waitFor();
 assert.equal(await page.locator('.work-card[data-work-id="main"] .work-task-label').textContent(), 'Implement Hermes integration');
 assert.match(await page.locator('.work-card[data-work-id="worker1"]').textContent(), /Inspect the protocol/);
 const question = page.locator('.ui-question-card');
 const answered = page.waitForResponse(response => response.url().includes('/agents/hermes/request') && response.request().postDataJSON()?.input?.action === 'dialog-answer');
 await question.getByRole('button', { name: 'once', exact: true }).click(); await answered;
 assert.equal(gateway.calls.find(c => c.method === 'approval.respond').params.execution_generation, 9);
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').length, 0, 'reading, board and approval never start a second turn');
 await page.getByLabel('Next project step').fill('/reload');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.getByRole('alert').filter({ hasText: 'Native slash executed in Hermes' }).waitFor();
 assert.equal(gateway.calls.filter(c => c.method === 'slash.exec').length, 1);
 assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit' || c.method === 'session.steer').length, 0);
 await page.getByLabel('Next project step').fill('/prefill');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.getByRole('alert').filter({ hasText: 'Native prefill ready' }).waitFor();
 await page.waitForFunction(() => document.querySelector('[aria-label="Next project step"]')?.value === '/prefill');
 assert.equal(await page.getByLabel('Next project step').inputValue(), '/prefill', 'native prefill survives clearing even when equal to the submitted command');
 assert.deepEqual(errors, []); console.log('Hermes browser fixture: neutral session picker, native chat, main/todo/two subagents and generation-bound approval passed');
} finally { await browser?.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); await service.stop(); await rm(home, { recursive: true, force: true }); }
