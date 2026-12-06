import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// A weak connection (phone, train): the first answers for the agent list and for an agent's chats do not arrive.
// The page must not show "unavailable" / "interrupted" / "could not be loaded"; it asks again and the agents appear.
const scenario = process.argv[2] ?? 'start';
let rosterFailures = 2, chatFailures = scenario === 'route' ? 0 : 3, eventFailures = scenario === 'outage' ? Infinity : 1;
if (scenario === 'outage') rosterFailures = 0;
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = value => res.end(JSON.stringify(value));
  const fail = () => { res.statusCode = 503; return out({ error: 'Gateway timeout' }); };
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') { if (rosterFailures-- > 0) return fail(); return out({ agents: [{ id: 'h', name: 'Peter', capabilities: ['projects', 'streams', 'messages', 'activity'] }] }); }
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input = {} } = JSON.parse(raw);
    if (chatFailures > 0) { if (capability === 'streams') chatFailures--; return fail(); }
    if (capability === 'projects') return out({ projects: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (input.action === 'read') return out({ id: 's1', title: 'Weak line chat', lifecycle: { core: { version: '0.1.1', revision: 'abc' }, startedAt: 1, state: 'running' }, messages: [{ id: 'm1', role: 'user', text: 'saved route message', timestamp: 1000 }], busy: false });
    if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Weak line chat', projectId: null }], features: ['turn-control-v1'] });
    return out({});
  }
  if (req.url.includes('events')) {
    if (eventFailures-- > 0) { res.writeHead(502, { 'content-type': 'application/json' }); return res.end('{"error":"gateway"}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n');
  }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
const forbidden = /unavailable|interrupted|could not be loaded|Partial discovery|failed|disconnected/i;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  // Whatever the page says at any moment of the bad start: never an error text about agents or the connection.
  await page.addInitScript(() => {
    window.seen = new Set();
    new MutationObserver(() => { for (const el of document.querySelectorAll('.workspace-error, #error, .workspace-context, .workspace-screen p, .workspace-tree p')) if (el.textContent && !el.hidden) window.seen.add(el.textContent); })
      .observe(document, { childList: true, subtree: true, characterData: true });
  });
  if (scenario === 'start') {
    await page.goto(origin);
    // The agent and its chat appear by themselves once the answers arrive (no reload, no click).
    await page.locator('.workspace-agent-heading', { hasText: 'Peter' }).first().waitFor({ state: 'attached', timeout: 60000 });
    await page.locator('.workspace-tree').getByText('Weak line chat', { exact: true }).first().waitFor({ state: 'attached', timeout: 60000 });
    const seen = await page.evaluate(() => [...window.seen]);
    assert.deepEqual(seen.filter(text => forbidden.test(text)), [], 'no error text during the weak start');
  } else if (scenario === 'route') {
    // The address names a chat of an agent whose list had not arrived when the page opened: the chat opens once the list is there.
    await page.goto(`${origin}/#/chat/h/s1`);
    await page.getByText('saved route message').first().waitFor({ state: 'attached', timeout: 60000 });
    assert.equal(await page.evaluate(() => location.hash), '#/chat/h/s1');
  } else {
    // The stream stays away for good: after 10 s of it (not after each single failed attempt) the notice says so.
    await page.goto(origin);
    await page.locator('.workspace-error').filter({ hasText: 'Workspace connection interrupted' }).waitFor({ timeout: 25000 });
  }
  assert.deepEqual(errors, []);
  console.log(`Weak connection (${scenario}): ok`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); await new Promise(resolve => backend.close(resolve)); process.exit(process.exitCode ?? 0); }
