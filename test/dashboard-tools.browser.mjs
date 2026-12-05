// End to end: an openui block in a chat message reads through ITS agent and writes through it too,
// at once, without any question to the operator.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const program = 'root = Stack([Metric("Tickets", t.count), Btn("Close 42", Action([@Run(close)])), Btn("Close all", Action([@Run(closeAll)]))])\nt = Query("list_tickets", {}, {count: 0})\nclose = Mutation("close_ticket", {id: 42})\ncloseAll = Mutation("close_ticket", {note: "' + 'z'.repeat(9000) + '"})';
const text = 'Board:\n\n```openui\n' + program + '\n```';
const seen = [];
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1 });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi-host', name: 'My PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/pi-host/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: ['pi-host-v1', 'pi-live-v1'] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [{ id: 'dash', title: 'Dash chat', projectId: null }] });
    if (capability === 'messages' && input.action === 'dashboard-tools') {
      assert.equal(input.streamId, 'dash', 'the tool request names its conversation');
      seen.push(input.op === 'list' ? 'list' : `${input.op}:${input.tool}`);
      if (input.op === 'list') return out({ tools: [{ name: 'list_tickets', kind: 'read' }, { name: 'close_ticket', kind: 'write' }] });
      if (input.tool === 'list_tickets') return out({ result: { count: 7 } });
      if (input.tool === 'close_ticket') return out({ result: { ok: true } });
    }
    if (input.action === 'read') return out({ id: 'dash', title: 'Dash chat', busy: false, messages: [{ id: 'm1', role: 'assistant', text }] });
    return out({});
  }
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const freePort = async () => { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const start = async () => { const port = await freePort(); const origin = `http://127.0.0.1:${port}`; return { origin, dashboard: await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` }) }; };
const browser = await chromium.launch({ headless: true });
const open = async origin => { const page = await browser.newPage(); page.errors = []; page.on('pageerror', e => page.errors.push(e.message)); await page.goto(origin); await page.getByRole('button', { name: /Dash chat/ }).first().click(); return page; };
const servers = [];
try {
  const server = await start(); servers.push(server);
  const page = await open(server.origin);
  await page.locator('.dashboard-stage .openui-block [data-metric="Tickets"]').waitFor({ timeout: 10000 });
  assert.equal(await page.locator('.workspace-content .openui-block').count(), 0, 'a relayed agent: dashboard on the stage, only a chip in the chat');
  await page.waitForFunction(() => document.querySelector('[data-metric="Tickets"]')?.textContent === '7', undefined, { timeout: 10000 });
  assert.ok(seen.includes('list') && seen.includes('call:list_tickets'), 'the read went to the agent');
  // A write runs on the first click: no dialog, no "Run once", exactly one call.
  await page.getByRole('button', { name: 'Close 42' }).click();
  await page.waitForFunction(() => true); await page.waitForTimeout(800);
  assert.equal(await page.getByRole('dialog').count(), 0, 'no confirmation dialog');
  assert.equal(await page.getByText('Run once').count(), 0);
  assert.equal(seen.filter(entry => entry === 'call:close_ticket').length, 1, 'the write ran once, at once');
  // Even arguments of any size are simply sent (nothing is held back for display).
  await page.getByRole('button', { name: 'Close all' }).click(); await page.waitForTimeout(800);
  assert.equal(await page.getByRole('dialog').count(), 0, 'no dialog for large arguments either');
  assert.equal(seen.filter(entry => entry === 'call:close_ticket').length, 2, 'the large write ran too');
  assert.deepEqual(page.errors, []);
  console.log('dashboard tools browser test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); for (const s of servers) await s.dashboard.stop(); backend.closeAllConnections(); backend.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 50); }
