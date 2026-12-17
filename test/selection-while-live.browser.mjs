import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// While an agent works, the operator must be able to select text (finished messages AND the live output) and copy it:
// a live update may never destroy the selection.
const history = [
 { id: 'u0', role: 'user', text: 'Start deployment', at: Date.now() - 20000 },
 { id: 'a0', role: 'assistant', text: 'The earlier answer which I want to copy word for word.', at: Date.now() - 10000 },
];
const clients = new Set(); let commands = [], seq = 0, live = '', thinking = '', busy = true;
const push = (kind, data) => {
 if (kind === 'command.status') commands = [data];
 if (kind === 'text.delta') live += data.delta;
 if (kind === 'thinking.delta') thinking += data.delta;
 const envelope = { v: 1, epoch: 'sel', session: 'chat', seq: ++seq, kind, data };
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
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Deployment', projectId: null }], features: [] });
  if (input.action === 'changes') return json({ epoch: 'sel', events: [] });
  return json({ id: 'chat', title: 'Deployment', busy, commands, messages: history, activity: busy ? { text: live, thinking, tools: {} } : null, stream: { epoch: 'sel', session: 'chat', seq } });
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
const selected = page => page.evaluate(() => String(getSelection()));
const pick = (page, selector) => page.evaluate(selector => { const el = document.querySelector(selector); const range = document.createRange(); range.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(range); return String(s); }, selector);
const settle = async page => { await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))); await page.waitForTimeout(150); };
try {
 const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
 const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Deployment', exact: true }).first().click();
 await page.getByText('The earlier answer', { exact: false }).waitFor();
 const deadline = Date.now() + 5000;
 while (!clients.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
 assert.ok(clients.size, 'live socket connected');
 push('thinking.delta', { delta: '**Checking the run**' });
 push('text.delta', { delta: 'Live answer part one.' });
 await page.getByText('Live answer part one.').waitFor();
 // 1. A finished message stays selected while live output keeps arriving.
 const old = await pick(page, '[data-message-id="a0"] p, [data-message-id="a0"] .body');
 assert.match(old, /earlier answer/);
 for (let i = 0; i < 5; i++) { push('text.delta', { delta: ` more ${i}` }); push('thinking.delta', { delta: ` step ${i}` }); await settle(page); }
 assert.equal(await selected(page), old, 'selection in a finished message survives live updates');
 // 2. Text of the live output itself can be selected and copied.
 const mine = await pick(page, '.tui-thinking pre');
 assert.match(mine, /Checking the run/);
 for (let i = 5; i < 9; i++) { push('text.delta', { delta: ` more ${i}` }); await settle(page); }
 const kept = await selected(page);
 assert.ok(kept.includes('Checking the run'), `selection in the live thinking survives live updates, got "${kept}"`);
 await page.evaluate(() => getSelection().removeAllRanges()); await settle(page);
 // Energy: an answer delta changes only the live answer. The history rows, the unchanged live thinking and the working line keep their nodes
 // (no new markdown, no new measuring of the history); the live answer still shows every delta.
 await page.evaluate(() => {
  window.kept = { row: document.querySelector('[data-message-id="a0"]'), thinking: document.querySelector('[data-live="thinking"]'), working: document.querySelector('.tui-working') };
  window.historyChanges = 0; window.historyWatch = new MutationObserver(list => { window.historyChanges += list.length; });
  window.historyWatch.observe(document.querySelector('.history-viewport'), { subtree: true, childList: true, attributes: true, characterData: true });
 });
 for (let i = 0; i < 6; i++) { push('text.delta', { delta: ` tail ${i}` }); await settle(page); }
 await page.locator('[data-live^="text"]').filter({ hasText: 'tail 5' }).waitFor({ timeout: 3000 });
 const stream = await page.evaluate(() => { window.historyWatch.disconnect(); return { changes: window.historyChanges, row: window.kept.row?.isConnected, thinking: window.kept.thinking?.isConnected, working: window.kept.working?.isConnected }; });
 assert.deepEqual(stream, { changes: 0, row: true, thinking: true, working: true }, `answer deltas leave history, thinking and working line untouched ${JSON.stringify(stream)}`);
 push('thinking.delta', { delta: ' and more thinking' });
 await page.locator('[data-live="thinking"]').filter({ hasText: 'and more thinking' }).waitFor({ timeout: 3000 });
 // 3. The live answer is selected, then the turn ends and its text moves into the history: the selection survives until released.
 const answer = await pick(page, '[data-live^="text"] .body, [data-live^="text"]');
 assert.match(answer, /Live answer part one/);
 busy = false; live = ''; thinking = '';
 history.push({ id: 'a1', role: 'assistant', text: 'Live answer part one. Final.', at: Date.now() });
 push('entry.appended', { message: history.at(-1) });
 push('turn.status', { busy: false });
 await settle(page);
 assert.ok((await selected(page)).includes('Live answer part one'), 'selection of the live answer survives the end of the turn');
 await page.evaluate(() => getSelection().removeAllRanges());
 await page.waitForFunction(() => !document.querySelector('[data-live]'), null, { timeout: 5000 });
 const status = {command:'pr-and-merge',runId:'test',state:'running',seq:1,phase:'Review',done:2,total:5};
 push('command.status',status);
 const line = page.locator('[role=status]').filter({hasText:'/pr-and-merge'});
 await line.filter({hasText:'Review · 2/5'}).waitFor({timeout:5000});
 push('command.status',{...status,state:'blocked',seq:2});
 await line.filter({hasText:'Blocked'}).waitFor({timeout:5000});
 assert.equal(await line.count(),1);
 await page.reload();
 await page.getByRole('button',{name:'Deployment',exact:true}).first().click();
 await line.filter({hasText:'Blocked'}).waitFor({timeout:5000});
 assert.equal(await line.count(),1);
 assert.deepEqual(errors, []);
 console.log('selection while live test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 50); }
