import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// The agent's answer must not vanish between the end of its streaming and the arrival of its durable entry (the write is asynchronous and
// can take seconds on a busy agent): the text stays on screen, then the durable message takes its place - nothing disappears and comes back.
const history = [{ id: 'u0', role: 'user', text: 'Start deployment', at: Date.now() - 10000 }];
const clients = new Set(); let seq = 0, live = '', busy = true;
const push = (kind, data) => {
 if (kind === 'text.delta') live += data.delta;
 if (kind === 'message.end') { /* the agent's live preview is gone, the durable row is not there yet */ live = ''; }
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
 const deadline = Date.now() + 5000;
 while (!clients.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
 assert.ok(clients.size, 'live socket connected');
 await page.evaluate(() => { window.__seen = []; const t0 = performance.now(); setInterval(() => { const text = document.querySelector('.workspace-content').innerText; window.__seen.push({ t: Math.round(performance.now() - t0), n: (text.match(/The deployment is done\./g) ?? []).length }); }, 40); });
 push('turn.status', { busy: true });
 push('text.delta', { delta: 'The deployment is done.' });
 await page.getByText('The deployment is done.', { exact: true }).waitFor();
 push('message.end', { role: 'assistant' }); push('turn.status', { busy: false }); // the turn ends BEFORE the durable entry (as the agent does it)
 // The durable entry comes 2.5 s later (asynchronous write on a busy agent).
 await page.waitForTimeout(2500);
 push('entry.appended', { message: { id: 'a-final', role: 'assistant', text: 'The deployment is done.', at: Date.now() } });
 await page.waitForTimeout(1500);
 const seen = await page.evaluate(() => window.__seen);
 const first = seen.findIndex(row => row.n > 0);
 assert.ok(first >= 0, 'the answer was shown');
 assert.ok(seen.slice(first).every(row => row.n === 1), `the answer is on screen exactly once the whole time, never gone, never twice: ${JSON.stringify(seen.slice(first).filter(row => row.n !== 1).slice(0, 4))}`);
 assert.deepEqual(errors, []); console.log('The answer stays on screen from the end of its streaming until its durable entry arrives.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); for (const client of clients) client.terminate(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
