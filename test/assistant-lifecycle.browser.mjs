import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// Hayate's pre-tool text used to remain a turn-long live preview below new user
// entries, without actions. Exercise the durable commentary protocol, including
// a delayed append after newer text, followed by authoritative reads/reload.
const history = [{ id: 'u0', role: 'user', text: 'Start deployment', at: Date.now() - 10000 }];
const clients = new Set(); let seq = 0, live = '', busy = true;
const push = (kind, data) => {
 if (kind === 'text.delta') live += data.delta;
 if (kind === 'message.end') live = '';
 if (kind === 'entry.appended') { history.push(data.message); if (!data.preserveLive && !data.message.progress && !data.message.notice && data.message.role === 'assistant') live = ''; }
 if (kind === 'turn.status') { busy = data.busy; if (!busy) live = ''; }
 const envelope = { v: 1, epoch: 'lifecycle', session: 'chat', seq: ++seq, kind, data };
 for (const client of clients) client.send(JSON.stringify({ type: 'event', agentId: 'peer', envelope }));
};
const backend = createServer(async (req, res) => {
 const url = new URL(req.url, 'http://fixture');
 const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
 if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
 if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-stream-v1': 1 });
 if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
 if (url.pathname === '/api/workspace/agents') return json({ agents: [{ id: 'peer', name: 'Hayate' }] });
 if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 if (url.pathname === '/api/workspace/agents/peer/read') {
  const input = JSON.parse(url.searchParams.get('input'));
  if (url.searchParams.get('capability') === 'projects') return json({ projects: [] });
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Deployment', projectId: null }], features: ['run-control-v1', 'fork-at-message-v1', 'rewind-from-message-v1'] });
  if (input.action === 'changes') return json({ epoch: 'lifecycle', events: [] });
  return json({ id: 'chat', title: 'Deployment', busy, messages: history, activity: busy ? { text: live, tools: { bash: 1 } } : null, stream: { epoch: 'lifecycle', session: 'chat', seq } });
 }
 if (req.method === 'POST') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (body.input?.action === 'send') push('entry.appended', { message: { id: body.input.id, role: 'user', text: body.input.text, at: Date.now() } });
  return json({ accepted: true });
 }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, client => { clients.add(client); client.once('close', () => clients.delete(client)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
 const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Deployment', exact: true }).first().click();
 await page.getByText('Start deployment', { exact: true }).waitFor();
 // Socket setup is an existing dependency, bounded to this test's startup.
 const deadline = Date.now() + 5000;
 while (!clients.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
 assert.ok(clients.size, 'live socket connected');
 push('text.delta', { delta: 'Checking the interrupted run.' });
 await page.getByText('Checking the interrupted run.', { exact: true }).waitFor();
 push('message.end', { role: 'assistant' });
 push('text.delta', { delta: 'Newer live output.' });
 push('entry.appended', { message: { id: 'a1', role: 'assistant', text: 'Checking the interrupted run.', at: Date.now() - 1000, progress: true }, preserveLive: true });
 await page.getByText('Newer live output.', { exact: true }).waitFor();
 const assistant = page.locator('article[data-message-id="a1"]');
 await assistant.hover();
 assert.equal(await assistant.getByRole('button', { name: 'Reply', exact: true }).isVisible(), true);
 assert.equal(await assistant.getByRole('button', { name: 'Copy', exact: true }).isVisible(), true);
 await assistant.getByRole('button', { name: 'Reply', exact: true }).click();
 await page.getByRole('textbox').first().fill('Deploy it!');
 await page.getByRole('button', { name: /Send/ }).first().click();
 await page.waitForFunction(() => document.querySelector('.bui-composer textarea').value === '' && !document.querySelector('.bui-composer button[type=submit]').disabled);
 const verify = async () => {
  const userId = history.find(message => message.role === 'user' && message.text.includes('Deploy it!'))?.id;
  assert.ok(userId, 'fixture recorded the delivered user message');
  const rows = page.locator('.history-viewport article.message');
  // Composer readiness does not wait for transcript reconciliation.
  await rows.and(page.locator(`[data-message-id="${userId}"]`)).waitFor({ state: 'visible' });
  const ids = await rows.evaluateAll(messages => messages.map(row => row.dataset.messageId));
  assert.ok(ids.indexOf('a1') >= 0 && ids.indexOf('a1') < ids.indexOf(userId), 'older model message stays above the delivered user message');
  assert.equal(await page.locator('article.assistant').filter({ hasText: 'Checking the interrupted run.' }).count(), 1, 'no duplicate live copy (the user quote is not a second assistant message)');
  assert.equal(await assistant.getByRole('button', { name: 'Reply', exact: true }).count(), 1);
 };
 await verify();
 push('entry.appended', { message: { id: 'a2', role: 'assistant', text: 'Deployment finished.', at: Date.now() + 1000 } });
 push('turn.status', { busy: false });
 await page.getByText('Deployment finished.', { exact: true }).waitFor();
 assert.equal(await page.getByText('Newer live output.', { exact: true }).count(), 0);
 await page.reload();
 await page.getByRole('button', { name: 'Deployment', exact: true }).first().click();
 await page.getByText('Deployment finished.', { exact: true }).waitFor();
 await verify();
 assert.deepEqual(errors, []);
 console.log('Assistant commentary: chronological, actionable, durable, no stale live duplicate.');
} finally {
 await browser.close(); await dashboard.stop?.();
 for (const client of wss.clients) client.terminate(); wss.close(); backend.closeAllConnections?.(); backend.close();
}
