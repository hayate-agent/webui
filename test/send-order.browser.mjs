import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// A message sent into a RUNNING chat belongs where it happened: between the output before it and the output after it, live, without a reload.
// The agent lists a steering message AFTER results that were produced later than the operator typed it, and only once it is delivered.
const t0 = Date.parse('2026-12-02T10:00:00Z');
const stamp = seconds => new Date(t0 + seconds * 1000).toISOString();
const history = [{ id: 'u0', role: 'user', text: 'Start the job', timestamp: stamp(0), order: t0 }, { id: 'a0', role: 'assistant', text: 'Working on it', timestamp: stamp(1), order: t0 + 1000 }];
const clients = new Set(), sent = []; let seq = 0;
const envelope = (kind, data) => ({ v: 1, epoch: 'e1', session: 'chat', seq: ++seq, kind, data });
const push = (kind, data) => { if (kind === 'entry.appended') history.push(data.message); const frame = { type: 'event', agentId: 'peer', envelope: envelope(kind, data) }; for (const client of clients) client.send(JSON.stringify(frame)); };
const backend = createServer(async (req, res) => {
 const url = new URL(req.url, 'http://fixture'); const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
 if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
 if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-stream-v1': 1 });
 if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
 if (url.pathname === '/api/workspace/agents') return json({ agents: [{ id: 'peer', name: 'Remote PI' }] });
 if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 if (url.pathname === '/api/workspace/agents/peer/read') {
  const input = JSON.parse(url.searchParams.get('input'));
  if (url.searchParams.get('capability') === 'projects') return json({ projects: [] });
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Busy chat', projectId: null }], features: ['pi-host-v1', 'pi-live-v1'] });
  if (input.action === 'changes') return json({ epoch: 'e1', events: [] });
  return json({ id: 'chat', title: 'Busy chat', busy: true, messages: history, stream: { epoch: 'e1', session: 'chat', seq } });
 }
 if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; try { const body = JSON.parse(raw); if (body.input?.action === 'send') sent.push(body.input); } catch {} return json({ accepted: true }); }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => { clients.add(ws); ws.once('close', () => clients.delete(ws)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
const order = page => page.evaluate(() => [...document.querySelectorAll('.workspace-content article.message')].map(node => {
 if (node.classList.contains('tui-working')) return 'working';
 const row = node.cloneNode(true);
 row.querySelector('[data-message-status]')?.remove();
 return `${row.classList.contains('pending-receipt') ? 'pending:' : ''}${row.textContent.replace(/^(You|Assistant|Tool result)/, '').replace(/\d\d:\d\d\s?(AM|PM)?|\d\d\/\d\d/gi, '').replace(/\s+/g, ' ').trim()}`;
}));
try {
 const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click(); await page.getByText('Working on it', { exact: true }).waitFor();
 await page.waitForTimeout(300);
 push('turn.status', { busy: true });
 // The operator types at second 10; the agent is mid-tool and lists the message only later.
 await page.getByRole('textbox').first().fill('Please also check the logs');
 await page.getByRole('button', { name: /Send/ }).first().click();
 await page.getByText('Please also check the logs').first().waitFor();
 assert.equal(sent.length, 1, 'the message was sent once');
 const operatorRow = page.getByRole('article').filter({ hasText: 'Please also check the logs' });
 await operatorRow.locator('[data-message-status="accepted"]').waitFor();
 await page.waitForFunction(() => !document.querySelector('#send, button[type=submit]')?.disabled, null, { timeout: 5000 }).catch(() => {});
 await page.waitForTimeout(600);
 // Output produced AFTER the operator typed (results of the running tool), appended before the steering message.
 const typedAt = Date.now();
 push('entry.appended', { message: { id: 'r1', role: 'assistant', text: 'Output after typing', timestamp: new Date(typedAt + 2000).toISOString(), order: typedAt + 2000 } });
 await page.getByText('Output after typing', { exact: true }).waitFor();
 const midway = await order(page);
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-mid.png') });
 assert.deepEqual(midway.filter(row => row !== 'working'), ['Start the job', 'Working on it', 'pending:Please also check the logs', 'Output after typing'], `while undelivered the message stands where it was sent, output that came later follows it: ${JSON.stringify(midway)}`);
 // Now the agent delivers the steering message (it keeps its own, earlier time).
 push('entry.appended', { message: { id: 'u1', role: 'user', text: 'Please also check the logs', timestamp: new Date(typedAt + 500).toISOString(), order: typedAt + 500 } });
 push('entry.appended', { message: { id: 'r2', role: 'assistant', text: 'Later output', timestamp: new Date(typedAt + 4000).toISOString(), order: typedAt + 4000 } });
 await page.getByText('Later output', { exact: true }).waitFor();
 push('message.status', { messageId: 'u1', status: 'failed' });
 await operatorRow.getByRole('img', { name: 'Die Verarbeitung ist fehlgeschlagen' }).waitFor();
 const rows = await order(page);
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 assert.deepEqual(rows.filter(row => row !== 'working'), ['Start the job', 'Working on it', 'Please also check the logs', 'Output after typing', 'Later output'], `live order, no reload: ${JSON.stringify(rows)}`);
 assert.equal(rows.some(row => row.startsWith('pending:')), false, 'the delivered message replaced the pending one');
 assert.deepEqual(errors, []);
 console.log('A message sent into a running chat is sorted into place live.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); for (const c of wss.clients) c.terminate(); wss.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
