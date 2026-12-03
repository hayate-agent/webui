import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// The reply to an operator command (closing an order) must not look like output of the agent: set apart, italic, muted, marked.
const t0 = Date.parse('2026-12-02T10:00:00Z');
const stamp = seconds => new Date(t0 + seconds * 1000).toISOString();
const history = [{ id: 'u0', role: 'user', text: 'Close the order', timestamp: stamp(0), order: t0 }, { id: 'a0', role: 'assistant', text: 'The agent answers in **its own** words', timestamp: stamp(1), order: t0 + 1000 },
  { id: 'n0', role: 'assistant', notice: true, text: 'Auftrag erledigt · t1 · Generation 1, Revision 2', timestamp: stamp(2), order: t0 + 2000 }, { id: 'a1', role: 'assistant', notice: 'yes', text: 'Truthy is not a notice', timestamp: stamp(3), order: t0 + 3000 }];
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
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Notice chat', projectId: null }], features: ['pi-host-v1', 'pi-live-v1'] });
  if (input.action === 'changes') return json({ epoch: 'e1', events: [] });
  return json({ id: 'chat', title: 'Notice chat', busy: true, messages: history, stream: { epoch: 'e1', session: 'chat', seq } });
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
try {
 const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Notice chat', exact: true }).first().click(); await page.getByText('Auftrag erledigt', { exact: false }).waitFor();
 await page.getByText('Truthy is not a notice').waitFor();
 const info = await page.evaluate(() => {
  const read = text => { const p = [...document.querySelectorAll('.workspace-content article.message')].find(a => a.textContent.includes(text)); if (!p) return null; const inner = p.querySelector('.tui-notice') ?? p.querySelector('p, [data-markdown-slot], div:not(.tui-time)'); const s = getComputedStyle(inner ?? p); return { cls: p.className, notice: !!p.querySelector('.tui-notice'), mark: p.querySelector('.tui-notice-mark')?.textContent ?? null, italic: s.fontStyle, color: s.color, edge: getComputedStyle(p).borderLeftStyle, sr: p.querySelector('.sr-only')?.textContent }; };
  return { agent: read('its own'), notice: read('Auftrag erledigt'), truthy: read('Truthy is not') };
 });
 assert.ok(info.notice?.notice, 'the command reply is a notice: ' + JSON.stringify(info));
 assert.equal(info.notice.italic, 'italic'); assert.equal(info.notice.edge, 'dashed'); assert.equal(info.notice.mark, 'Command reply'); assert.equal(info.notice.sr, 'Command reply');
 assert.notEqual(info.notice.color, info.agent.color, 'muted, not the colour of the agent text');
 assert.equal(info.agent.notice, false); assert.notEqual(info.agent.italic, 'italic'); assert.notEqual(info.agent.edge, 'dashed');
 assert.equal(info.truthy.notice, false, 'only notice === true counts');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 assert.deepEqual(errors, []);
 console.log('The reply to an operator command is set apart from the agent output.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); for (const c of wss.clients) c.terminate(); wss.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
