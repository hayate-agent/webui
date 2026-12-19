import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium, firefox } from 'playwright';
import { createDashboard } from '../server/server.mjs';
// Chat sends use REST even with a healthy WebSocket. Stop still uses a
// command frame, with same-opId POST fallback if its acknowledgement is lost.
const posts = [], frames = [], clients = new Set(), queued = []; let dropNextAck = false, loseChatResponse = true, outboxMode = 'unsupported', loseLiveResponse = false;
const sleeping = { id: 'sleeping', name: 'Second agent', connected: false };
const agents = [{ id: 'peer', name: 'Remote PI', features: ['pi-host-v1', 'pi-live-v1', 'durable-chat-v1'], connected: true }, sleeping];
let sleepingReads = 0;
const history = [{ id: 'hello', role: 'assistant', text: 'History' }];
const backend = createServer(async (req, res) => {
 const url = new URL(req.url, 'http://fixture');
 const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
 if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
 if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-commands-v1': 1, 'chat-outbox-v1': 1 });
 if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
 if (url.pathname === '/api/workspace/agents') return json({ agents });
 if (url.pathname === '/api/workspace/agents/sleeping/read') { sleepingReads++; return; } // Never answers.
 if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 if (url.pathname === '/api/workspace/agents/peer/read') {
  const input = JSON.parse(url.searchParams.get('input'));
  if (url.searchParams.get('capability') === 'projects') return json({ projects: [] });
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Live chat', projectId: null }], features: ['pi-host-v1', 'pi-live-v1'] });
  if (input.action === 'submission-status') return json({ status: 'unknown' });
  return json({ id: 'chat', title: 'Live chat', busy: true, messages: history });
 }
 if (url.pathname === '/api/workspace/chat-outbox' && req.method === 'GET') return json({ messages: queued });
 if (req.method === 'POST') {
  let body = ''; for await (const chunk of req) body += chunk; const parsed = JSON.parse(body); posts.push({ path: url.pathname, body: parsed });
  if (url.pathname === '/api/workspace/chat-outbox') {
   if (outboxMode === 'unsupported') { res.statusCode = 409; return json({ error: 'This agent does not support durable chat delivery; send the message live', code: 'DURABLE_CHAT_UNSUPPORTED', queued: false }); }
   if (outboxMode === 'conflict') { res.statusCode = 409; return json({ error: 'Message id already used for different content' }); }
   if (outboxMode === 'unknown') { res.writeHead(502); return res.end(); }
   const known = queued.find(row => row.id === parsed.id);
   const message = known ?? { id: parsed.id, streamId: parsed.streamId, agentId: parsed.agentId, state: 'queued', updatedAt: 1 };
   if (!known) queued.push(message);
   if (loseChatResponse) { loseChatResponse = false; res.writeHead(502); return res.end(); }
   res.statusCode = 202; return json({ duplicate: !!known, message });
  }
  if (parsed.input?.action === 'send' && loseLiveResponse) { loseLiveResponse = false; res.writeHead(502); return res.end(); }
  return json({ accepted: true });
 }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
 clients.add(ws); ws.once('close', () => clients.delete(ws));
 ws.send(JSON.stringify({ type: 'changed', revision: 'one' }));
 ws.on('message', data => {
  const frame = JSON.parse(data); frames.push(frame);
  if (dropNextAck) { dropNextAck = false; return; }
  ws.send(JSON.stringify({ type: 'ack', opId: frame.opId, ok: true, result: { accepted: true } }));
 });
}));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await (process.argv.includes('--firefox') ? firefox : chromium).launch({ headless: true });
try {
 const page = await browser.newPage(); await page.goto(origin);
 await page.getByRole('button', { name: 'Live chat', exact: true }).click(); await page.getByText('History', { exact: true }).waitFor();
 const offline = page.getByRole('button', { name: 'Second agent · Offline', exact: true });
 await offline.waitFor();
 assert.equal(sleepingReads, 0, 'roster does not interrogate an agent marked offline');
 const rosterChanged = () => { assert.ok(clients.size); for (const client of clients) client.send(JSON.stringify({ type: 'roster' })); };
 const discovery = page.waitForRequest(item => new URL(item.url()).pathname === '/api/workspace/agents/sleeping/read');
 sleeping.connected = true; rosterChanged();
 await page.getByRole('button', { name: 'Second agent', exact: true }).waitFor();
 await discovery;
 sleeping.connected = false; rosterChanged();
 await offline.waitFor(); // Even with the prior chat discovery held open.
 await page.getByRole('combobox', { name: 'PI delivery mode', exact: true }).click();
 await page.getByRole('option', { name: 'Follow up', exact: true }).click();
 await page.getByLabel('Next project step').fill('Over REST');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.waitForFunction(() => !document.querySelector('[aria-label="Next project step"]').value);
 const send = posts.find(post => post.body.input?.action === 'send');
 assert.ok(send, 'send uses the backend REST endpoint');
 assert.equal(send.path, '/api/workspace/agents/peer/request');
 assert.equal(send.body.input.text, 'Over REST');
 const unsupported = posts.find(post => post.path === '/api/workspace/chat-outbox');
 assert.ok(unsupported, 'outbox explicitly refused before REST live fallback');
 assert.equal(send.body.input.id, unsupported.body.id, 'fallback preserves submission ID');
 assert.equal(frames.some(frame => frame.input?.action === 'send'), false, 'no chat send over WebSocket');
 const stop = page.getByRole('button', { name: 'Stop PI', exact: true });
 await stop.click();
 await new Promise(resolve => setTimeout(resolve, 300));
 assert.ok(frames.some(frame => frame.input?.route?.endsWith('/abort')), 'stop travels as a WebSocket command');
 assert.equal(posts.filter(post => post.body.input?.route?.endsWith('/abort')).length, 0, 'healthy socket: no POST for stop');
 // Close the socket without the next stop acknowledgement. POST must reuse its opId.
 dropNextAck = true;
 const lostFrame = Promise.all([...clients].map(client => new Promise(resolve => client.once('message', data => {
  const frame = JSON.parse(data); client.terminate(); resolve(frame);
 }))));
 const response = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/agents/peer/request'));
 await stop.click();
 await response;
 const [lost] = await lostFrame, fallback = posts.find(post => post.body.input?.route?.endsWith('/abort'));
 assert.ok(fallback, 'unacknowledged stop falls back to POST');
 assert.equal(fallback.body.opId, lost.opId, 'POST reuses the opId (server dedup, never a second execution)');
 const draftLive = page.getByLabel('Next project step');
 // An available outbox must not turn an explicit idle submission into a follow-up.
 await page.getByLabel('PI delivery mode').click();
 await page.getByRole('option', { name: 'Send when idle', exact: true }).click();
 await draftLive.fill('Preserve idle intent');
 const idleResponse = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/agents/peer/request'));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 assert.equal((await idleResponse).status(), 200);
 await page.waitForFunction(() => !document.querySelector('[aria-label="Next project step"]').value);
 assert.equal(posts.find(post => post.body.input?.text === 'Preserve idle intent')?.body.input.mode, 'idle');
 assert.equal(posts.some(post => post.path === '/api/workspace/chat-outbox' && post.body.text === 'Preserve idle intent'), false);
 await page.getByLabel('PI delivery mode').click();
 await page.getByRole('option', { name: 'Follow up', exact: true }).click();
 // Conflict and unknown must never use live fallback.
 for (const mode of ['conflict', 'unknown']) {
  outboxMode = mode; const liveBefore = posts.filter(post => post.body.input?.action === 'send').length;
  await draftLive.fill(`blocked ${mode}`);
  const rejected = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); await rejected;
  await page.waitForTimeout(100);
  assert.equal(posts.filter(post => post.body.input?.action === 'send').length, liveBefore, `${mode} cannot fall back`);
  assert.equal(await draftLive.inputValue(), `blocked ${mode}`);
 }
 outboxMode = 'unsupported'; loseLiveResponse = true;
 await draftLive.fill('uncertain live fallback');
 const lostLive = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/agents/peer/request'));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); assert.equal((await lostLive).status(), 502);
 await page.waitForTimeout(100);
 const liveCount = posts.filter(post => post.body.input?.action === 'send').length;
 const outboxCount = posts.filter(post => post.path === '/api/workspace/chat-outbox').length;
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); await page.waitForTimeout(150);
 assert.equal(posts.filter(post => post.body.input?.action === 'send').length, liveCount, 'uncertain live send is not replayed');
 assert.equal(posts.filter(post => post.path === '/api/workspace/chat-outbox').length, outboxCount, 'uncertain live send does not switch back to outbox');
 outboxMode = 'queue';
 // Use a fresh socket to drive an authoritative disconnect for an open chat.
 const offlinePage = await browser.newPage(); await offlinePage.goto(origin);
 await offlinePage.getByRole('button', { name: 'Live chat', exact: true }).click(); await offlinePage.getByText('History', { exact: true }).waitFor();
 agents[0].connected = false; rosterChanged();
 const queue = offlinePage.getByRole('button', { name: 'Queue message', exact: true });
 await queue.waitFor();
 const draft = offlinePage.getByLabel('Next project step');
 await offlinePage.getByLabel('PI delivery mode').click();
 await offlinePage.getByRole('option', { name: 'Send when idle', exact: true }).click();
 await draft.fill('Explicit idle while offline');
 await queue.click();
 await offlinePage.locator('.workspace-error:visible').getByText('Send when idle requires a connected agent. Nothing was sent.', { exact: true }).waitFor();
 assert.equal(await draft.inputValue(), 'Explicit idle while offline');
 assert.equal(posts.some(post => [post.body.text, post.body.input?.text].includes('Explicit idle while offline')), false);
 await offlinePage.getByLabel('PI delivery mode').click();
 await offlinePage.getByRole('option', { name: 'Follow up', exact: true }).click();
 await draft.fill('While offline');
 const first = offlinePage.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
 await queue.click(); assert.equal((await first).status(), 502);
 assert.equal(await draft.inputValue(), 'While offline');
 await queue.click();
 const bubble = offlinePage.locator('article.user').filter({ hasText: 'While offline' });
 await bubble.locator('[data-message-status="follow-up-queued"]').waitFor();
 assert.equal(await offlinePage.locator('.workspace-chat-outbox-status:visible').count(), 0);
 const attempts = posts.filter(post => post.path === '/api/workspace/chat-outbox' && post.body.text === 'While offline');
 assert.equal(attempts.length, 2);
 assert.deepEqual(attempts[1].body, attempts[0].body, 'same ID and payload after uncertain HTTP acceptance');
 assert.equal(queued.length, 1);
 assert.equal(frames.some(frame => frame.type === 'chat-send'), false);
 assert.equal(await draft.inputValue(), '');
 for (const client of clients) client.send(JSON.stringify({ type: 'chat-status', message: { ...queued[0], state: 'delivered', updatedAt: 2 } }));
 await bubble.getByRole('img', { name: 'Vom Agenten angenommen' }).waitFor();
 assert.equal(await bubble.count(), 1);
 assert.equal(await offlinePage.getByText('Message accepted by the agent.').count(), 0);
 assert.equal(await offlinePage.locator('.workspace-chat-outbox-status:visible').count(), 0);
 if (process.env.SHOT) await bubble.screenshot({ path: process.env.SHOT });
 // The durable receipt stays on the submitted ID, even when another user
 // message has identical text and newer output has already arrived.
 const id = queued[0].id;
 history.push({ id: 'old', role: 'user', text: 'While offline' },
  { id, role: 'user', text: 'While offline' }, { id: 'after', role: 'assistant', text: 'Later output' });
 agents[0].connected = true; rosterChanged();
 for (const client of clients) client.send(JSON.stringify({ type: 'changed', revision: 'history' }));
 const exact = offlinePage.locator('article.user[data-message-id="' + id + '"]');
 await exact.locator('[data-message-status="accepted"]').waitFor({ timeout: 8000 });
 assert.equal(await bubble.count(), 2, 'history replaces the provisional row');
 assert.equal(await offlinePage.locator('article[data-message-id="old"] .message-status').count(), 0);
 assert.equal(await exact.evaluate(row => !!(row.compareDocumentPosition(document.querySelector('article[data-message-id="after"]')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
 history[2].deliveryStatus = 'completed';
 for (const client of clients) client.send(JSON.stringify({ type: 'changed', revision: 'completed' }));
 await exact.locator('[data-message-status="completed"]').waitFor({ timeout: 8000 });
 for (const client of clients) client.send(JSON.stringify({ type: 'chat-status', message: { ...queued[0], state: 'delivered', updatedAt: 3 } }));
 queued[0] = { ...queued[0], state: 'delivered', updatedAt: 3 };
 await offlinePage.reload();
 await exact.locator('[data-message-status="completed"]').waitFor({ timeout: 8000 });
 assert.equal(await offlinePage.getByText('Message accepted by the agent.').count(), 0);
 console.log('Browser: REST chat, offline roster, distinct backend/agent receipts, same-ID retry, and WebSocket stop fallback.');
} finally { await browser.close(); await dashboard.stop(); for (const c of wss.clients) c.terminate(); wss.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
