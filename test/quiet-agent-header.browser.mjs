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
    if (capability === 'streams') return out({ lifecycle, streams: [{ id: 's1', title: 'Quiet header', projectId: null }], features: ['turn-control-v1'] });
    if (input.action === 'read') { reads++; return out({ id: 's1', title: 'Quiet header', lifecycle, busy, usage: { model: 'anthropic/opus', percent: 12, contextWindow: 200000, totals: {} }, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null }); }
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
  const dot = page.locator('.agent-connection-dot'); await dot.waitFor();
  assert.equal(await dot.getAttribute('data-state'), 'connected');
  assert.equal(await page.locator('.agent-header-meta .workspace-context').textContent(), 'Peter');
  assert.equal(await page.locator('.agent-lifecycle').textContent(), 'Core 0.1.1');
  await page.evaluate(() => {
    window.headerMutations = [];
    const context = document.querySelector('.agent-header-meta .workspace-context');
    new MutationObserver(records => window.headerMutations.push(...records.map(r => r.type))).observe(context, { childList: true, characterData: true, subtree: true });
  });
  const header = page.locator('.chat-heading-identity'), before = await header.boundingBox();
  busy = false; const previousReads = reads;
  await page.waitForResponse(response => response.url().endsWith('/api/workspace/agents/h/request') && response.request().postDataJSON()?.input?.action === 'read', { timeout: 8000 });
  await page.waitForTimeout(100);
  assert.ok(reads > previousReads, 'busy change was read by periodic refresh');
  assert.deepEqual(await page.evaluate(() => window.headerMutations), []);
  assert.doesNotMatch(await header.textContent(), /Working|follow up|Connected.*idle/);
  offline = true;
  await page.waitForFunction(() => document.querySelector('.agent-connection-dot')?.dataset.state === 'disconnected', null, { timeout: 12000 });
  assert.equal((await header.boundingBox()).height, before.height, 'offline adds no text row or layout shift');
  assert.match(await dot.getAttribute('aria-label'), /draft kept/);
  offline = false;
  lifecycle = { ...lifecycle, previous: { version: '0.1.1', revision: 'old', startedAt: 1000 } };
  await page.waitForFunction(() => document.querySelector('.agent-lifecycle')?.textContent.endsWith('Updated'), null, { timeout: 20000 });
  assert.equal(await dot.getAttribute('data-state'), 'connected');
  const animation = await dot.evaluate(element => getComputedStyle(element).animationName);
  assert.equal(animation, 'none');
  assert.deepEqual(await page.evaluate(() => window.headerMutations), []);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile header has no horizontal overflow');
  assert.deepEqual(errors, []);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  console.log('Quiet header: unchanged identity through busy/idle/offline/recovery, Core update visible, no animation/layout shift, mobile fits.');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
