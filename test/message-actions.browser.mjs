import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// Messenger-style actions beside every message: Reply quotes it in the composer, Forward continues in a new chat, Delete removes it and everything after.
const t0 = Date.parse('2026-12-02T10:00:00Z');
const stamp = seconds => new Date(t0 + seconds * 1000).toISOString();
const FEATURES = (process.env.FEATURES ?? 'pi-host-v1,pi-live-v1').split(',');
const history = [{ id: 'u0', role: 'user', text: 'Start the job', timestamp: stamp(0), order: t0 }, { id: 'a0', role: 'assistant', text: 'Working on it\nsecond line', timestamp: stamp(1), order: t0 + 1000 },
  { id: 'a1', role: 'assistant', text: '', thinking: 'Let me think about it', timestamp: stamp(2), order: t0 + 2000 }, { id: 'u1', role: 'user', text: 'Thanks', timestamp: stamp(3), order: t0 + 3000 }];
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
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Action chat', projectId: null }], features: FEATURES });
  if (input.action === 'changes') return json({ epoch: 'e1', events: [] });
  if (input.streamId === 'forked') return json({ id: 'forked', title: 'Action chat · Fork', busy: false, messages: history.slice(0, 2), stream: { epoch: 'e1', session: 'forked', seq } });
  return json({ id: 'chat', title: 'Action chat', busy: false, messages: history, stream: { epoch: 'e1', session: 'chat', seq } });
 }
 if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; try { const body = JSON.parse(raw); sent.push(body.input);
  if (body.input?.action === 'fork') return json({ id: 'forked', title: 'Action chat · Fork', text: '' });
  if (body.input?.action === 'rewind') { const at = history.findIndex(m => m.id === body.input.entryId); if (at >= 0) history.splice(at); return json({ rewound: true }); } } catch {} return json({ accepted: true }); }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => { clients.add(ws); ws.once('close', () => clients.delete(ws)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
 const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Action chat', exact: true }).first().click(); await page.getByText('Thanks', { exact: true }).waitFor();
 const row = text => page.locator('.workspace-content article.message').filter({ hasText: text }).first();
 const names = async text => row(text).locator('[data-message-action]').evaluateAll(nodes => nodes.map(node => node.dataset.messageAction));
 const wanted = FEATURES.includes('fork-at-message-v1') ? FEATURES.includes('rewind-from-message-v1') ? ['reply', 'forward', 'copy', 'delete'] : ['reply', 'forward', 'copy'] : FEATURES.includes('rewind-from-message-v1') ? ['reply', 'copy', 'delete'] : ['reply', 'copy'];
 for (const text of ['Start the job', 'Working on it', 'Let me think about it', 'Thanks']) assert.deepEqual(await names(text), wanted, `${text}: actions on every message kind`);
 // hidden until hover, visible on hover
 const bar = row('Working on it').locator('.message-actions');
 assert.equal(await bar.evaluate(node => getComputedStyle(node).opacity), '0', 'quiet while not hovered');
 await row('Working on it').hover(); await page.waitForTimeout(250);
 assert.equal(await bar.evaluate(node => getComputedStyle(node).opacity), '1', 'visible on hover');
 const icon = await row('Working on it').locator('.message-action-reply svg').boundingBox();
 assert.ok(icon.width >= 13 && icon.height >= 13, `the icon is drawn, not squeezed ${JSON.stringify(icon)}`);
 const box = await row('Working on it').locator('[data-message-action=reply]').boundingBox();
 assert.ok(box.width <= 28 && box.height <= 28, `small icons ${JSON.stringify(box)}`);
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 // Reply: quote in the composer, typed text stays
 const editor = page.getByRole('textbox').first();
 await editor.fill('My note');
 await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=reply]').click();
 assert.equal(await editor.inputValue(), 'My note\n\n> Working on it\n> second line\n\n');
 await row('Let me think about it').hover(); await row('Let me think about it').locator('[data-message-action=reply]').click();
 assert.match(await editor.inputValue(), /> Let me think about it\n\n$/, 'a thinking block is quoted by its thinking');
 assert.equal(await editor.evaluate(node => document.activeElement === node), true, 'the cursor is in the composer');
 assert.equal(sent.length, 0, 'Reply sends nothing');
 await editor.fill('');
 // Copy: the whole text of the message on the clipboard, also while the agent is running and events keep arriving (the reported case).
 const clip = () => page.evaluate(() => navigator.clipboard.readText());
 await page.evaluate(() => navigator.clipboard.writeText('before'));
 await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Working on it\nsecond line'));
 assert.equal(await clip(), 'Working on it\nsecond line', 'the full text, line break included, no quote marks');
 assert.equal(await row('Working on it').locator('[data-message-action=copy]').getAttribute('data-done'), 'true', 'the icon confirms (check mark)');
 assert.equal(await editor.inputValue(), '', 'Copy does not touch the composer');
 assert.equal(sent.length, 0, 'Copy sends nothing');
 await row('Let me think about it').hover(); await row('Let me think about it').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Let me think about it'));
 // The agent works: the turn is busy and new rows arrive every 150 ms while the operator hovers and clicks.
 push('turn.status', { busy: true });
 let tick = 0; const stream = setInterval(() => push('entry.appended', { message: { id: `busy-${++tick}`, role: 'assistant', text: `Busy output ${tick}`, timestamp: new Date().toISOString(), order: Date.now() } }), 150);
 try {
  await page.getByText('Busy output 2', { exact: true }).waitFor();
  const target = row('Thanks'); await target.hover();
  await target.locator('[data-message-action=copy]').hover();
  // Streaming must not detach the hovered row or scroll its controls away.
  await target.evaluate(node => {
   window.__actionRow = node;
   window.__actionRowDetached = false;
   window.__actionObserver = new MutationObserver(records => {
    if (records.some(record => [...record.removedNodes].some(removed => removed === node || removed.contains?.(node)))) window.__actionRowDetached = true;
   });
   window.__actionObserver.observe(node.parentNode, { childList: true });
  });
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__actionRowDetached), false, 'live updates keep the hovered row mounted');
  await target.locator('[data-message-action=copy]').click();
  await page.evaluate(() => window.__actionObserver.disconnect());
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Thanks'));
  const live = row('Busy output 3'); await live.hover(); await live.locator('[data-message-action=copy]').click();
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Busy output 3'));
 } finally { clearInterval(stream); push('turn.status', { busy: false }); }
 // Without the Clipboard API (plain http, refused permission) the old way still copies.
 await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('refused')), readText: () => Promise.resolve('') }, configurable: true }); window.__copied = undefined; document.addEventListener('copy', event => { window.__copied = document.getSelection().toString(); }, true); });
 await row('Start the job').hover(); await row('Start the job').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => window.__copied === 'Start the job');
 assert.equal(await row('Start the job').locator('[data-message-action=copy]').getAttribute('data-done'), 'true', 'the fallback confirms too');
 assert.equal(await page.locator('.clipboard-holder').count(), 0, 'the helper field is gone again');
 if (wanted.includes('forward')) {
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=forward]').click();
  await page.waitForFunction(() => document.querySelector('.workspace-content')?.textContent.includes('Working on it') && !document.querySelector('.workspace-content')?.textContent.includes('Thanks'));
  const fork = sent.find(item => item.action === 'fork'); assert.ok(fork, 'a fork was requested'); assert.equal(fork.entryId, 'a0'); assert.equal(fork.at, true, 'up to and including this message'); assert.equal(fork.streamId, 'chat');
  assert.equal(await page.getByRole('textbox').first().evaluate(node => document.activeElement === node), true, 'the composer of the new chat has the cursor');
  await page.getByRole('button', { name: 'Action chat', exact: true }).first().click(); await page.getByText('Thanks', { exact: true }).waitFor();
 }
 if (wanted.includes('delete')) {
  await row('Thanks').hover(); await row('Thanks').locator('[data-message-action=delete]').click();
  await page.getByRole('dialog').waitFor(); assert.equal(sent.some(item => item.action === 'rewind'), false, 'nothing is deleted before the operator confirms');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(sent.some(item => item.action === 'rewind'), false, 'cancel deletes nothing');
  await row('Thanks').hover(); await row('Thanks').locator('[data-message-action=delete]').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.workspace-content')?.textContent.includes('Thanks'));
  const rewind = sent.find(item => item.action === 'rewind'); assert.equal(rewind.entryId, 'u1'); assert.equal(rewind.streamId, 'chat');
  assert.equal(await page.getByText('Let me think about it').count() > 0, true, 'what came before stays');
 }
 assert.deepEqual(errors, []);
 console.log(`Message actions (${wanted.join(', ')}) work.`);
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); for (const c of wss.clients) c.terminate(); wss.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
