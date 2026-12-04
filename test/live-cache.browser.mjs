import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// A live event for a chat that is not open makes its cached page stale: the page is re-read in the background, so switching
// back paints the CURRENT text at once (here the authoritative read is made slow on purpose and must not be waited for).
const reads = [], clients = new Set(); let version = 1, slowA = false;
const push = frame => { for (const client of clients) client.send(JSON.stringify(frame)); };
const backend = createServer(async (req, res) => {
 const url = new URL(req.url, 'http://fixture');
 const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
 if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
 if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1 });
 if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
 if (url.pathname === '/api/workspace/agents') return json({ agents: [{ id: 'peer', name: 'Remote PI' }] });
 if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 if (url.pathname === '/api/workspace/agents/peer/read') {
  const input = JSON.parse(url.searchParams.get('input'));
  if (url.searchParams.get('capability') === 'projects') return json({ projects: [] });
  if (input.action === 'list') return json({ streams: [{ id: 'a', title: 'Chat A', projectId: null }, { id: 'b', title: 'Chat B', projectId: null }], features: ['pi-host-v1'] });
  if (input.action === 'read') {
   reads.push({ id: input.streamId, at: Date.now() });
   if (input.streamId === 'a' && slowA) await new Promise(resolve => setTimeout(resolve, 4000));
   return json({ id: input.streamId, title: `Chat ${input.streamId.toUpperCase()}`, messages: [{ id: `m${input.streamId}${input.streamId === 'a' ? version : 1}`, role: 'assistant', text: input.streamId === 'a' ? `Answer v${version}` : 'Answer B' }] });
  }
  return json({});
 }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => { clients.add(ws); ws.once('close', () => clients.delete(ws)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Chat A', exact: true }).click(); await page.getByText('Answer v1', { exact: true }).waitFor();
 await page.getByRole('button', { name: 'Chat B', exact: true }).click(); await page.getByText('Answer B', { exact: true }).waitFor();
 // Chat A changes while B is open: only an event arrives on the socket.
 version = 2; const before = reads.filter(read => read.id === 'a').length;
 push({ type: 'event', agentId: 'peer', envelope: { v: 1, epoch: 'epoch-1', session: 'a', seq: 1, kind: 'turn.status', data: { busy: false } } });
 for (let i = 0; i < 40 && reads.filter(read => read.id === 'a').length === before; i++) await page.waitForTimeout(100);
 assert.equal(reads.filter(read => read.id === 'a').length, before + 1, 'the stale cached chat is re-read in the background');
 push({ type: 'event', agentId: 'peer', envelope: { v: 1, epoch: 'epoch-1', session: 'a', seq: 2, kind: 'turn.status', data: { busy: false } } });
 push({ type: 'event', agentId: 'peer', envelope: { v: 1, epoch: 'epoch-1', session: 'unknown', seq: 1, kind: 'turn.status', data: { busy: false } } });
 await page.waitForTimeout(300);
 assert.equal(reads.some(read => read.id === 'unknown'), false, 'chats that are not cached are not read');
 // Back to A: the refreshed page shows at once, although the authoritative read is slow now.
 slowA = true; const started = Date.now();
 await page.getByRole('button', { name: 'Chat A', exact: true }).click();
 await page.getByText('Answer v2', { exact: true }).waitFor({ timeout: 2000 });
 assert.ok(Date.now() - started < 2000, 'the current text is shown without waiting for the slow read');
 assert.deepEqual(errors, []);
 console.log('Live events refresh cached chats in the background: passed.');
} finally { await browser.close(); await dashboard.stop?.(); await new Promise(resolve => { backend.closeAllConnections?.(); backend.close(resolve); }); }
