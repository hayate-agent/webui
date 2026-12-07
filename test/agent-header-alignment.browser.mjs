import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

let busy = true, offline = false, reads = 0;
let lifecycle = { core: { version: '0.1.1', revision: 'abc123' }, startedAt: 1760000000000, state: 'running' };
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Peter', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (offline) { res.statusCode = 502; return out({ error: 'Agent unavailable' }); }
    if (capability === 'projects') return out({ projects: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ lifecycle, streams: [{ id: 's1', title: 'Quiet header', projectId: null }], features: ['turn-control-v1','session-model-v1'] });
    if (input.action === 'read') { reads++; return out({ id: 's1', title: 'Quiet header', lifecycle, busy, usage: { model: 'anthropic/opus', percent: 12, contextWindow: 200000, totals: { input: 2000000, output: 41000, cacheRead: 10200000 } }, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null }); }
    return out({});
  }
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Quiet header', exact: true }).first().click();
  await page.locator('.agent-connection-dot').waitFor();
  await page.locator('[data-model-picker]').waitFor();
  const rows = await page.evaluate(() => [[...document.querySelectorAll('.agent-header-meta > :not([hidden])')], [...document.querySelectorAll('[data-context-meter] > *')]].map(row => row.map(e => { const r = e.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2); })));
  for (const row of rows) { assert.ok(row.length > 1); assert.ok(Math.max(...row) - Math.min(...row) <= 1, `header row items share one centre line: ${row}`); }
  console.log('agent header alignment ok');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
