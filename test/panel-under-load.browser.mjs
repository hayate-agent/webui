// An agent under load answers too late, not at all, or with an empty feature list for a moment. The Agents panel must not be
// lost for that: it comes back by itself (no page reload) and a later empty answer does not close it.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

let listFail = true, projectsFail = true, emptyFeatures = false, listCalls = 0;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') { if (projectsFail) { res.statusCode = 503; return out({ error: 'busy' }); } return out({ projects: [], features: [] }); }
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') { listCalls++; if (listFail) { res.statusCode = 503; return out({ error: 'busy' }); } return out({ streams: [{ id: 's1', title: 'Busy chat', projectId: null }, { id: 's2', title: 'Quiet chat', projectId: null }], features: emptyFeatures ? [] : ['work-list-v1'] }); }
  if (input.action === 'work') return out(input.streamId === 's1' ? { records: [{ id: 'r1', source: 'main', state: 'active', goal: 'Fix it', updatedAt: 3, hiddenTasks: 0, tasks: [{ id: 'a', label: 'Step one', state: 'running' }] }], total: 1 } : { records: [], total: 0 });
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.clock.install();   // the retry delay (20 s) is driven by hand
 await page.goto(origin); await page.waitForTimeout(500);
 const chat = name => page.getByRole('button', { name, exact: true }).first();
 const tick = async until => { for (let i = 0; i < 14 && !await until(); i++) { await page.clock.fastForward(21000); await page.waitForTimeout(350); } };
 const panelOpens = async (why) => { await chat('Quiet chat').click(); await page.waitForTimeout(300); await chat('Busy chat').click(); await page.locator('.work-panel').waitFor({ state: 'visible', timeout: 6000 }).catch(() => assert.fail(why)); };
 // 1. The agent is overloaded when the page loads: no chats yet. It is asked again by itself (no reload).
 assert.equal(await chat('Busy chat').isVisible().catch(() => false), false);
 listFail = false; await tick(() => chat('Busy chat').isVisible());   // projects still fail: incomplete, so it keeps being asked
 await chat('Busy chat').waitFor({ timeout: 3000 });
 await panelOpens('after the retry the panel opens without a page reload');
 // 2. It answers with an EMPTY feature list while loaded (projects keep failing, so discovery runs again): the panel must stay.
 emptyFeatures = true; const before = listCalls; await tick(() => listCalls > before + 1);
 await panelOpens('an empty feature list from a loaded agent does not remove the panel');
 // 3. It does not answer at all after having answered before: known features stay.
 listFail = true; const before2 = listCalls; await tick(() => listCalls > before2 + 1);
 await panelOpens('an agent that stops answering keeps its panel');
 // 4. "Refresh chats" with an empty feature list (showAgentStreams) keeps it as well.
 listFail = false; projectsFail = false; await tick(() => false.valueOf() || true); await page.waitForTimeout(600);
 await page.getByRole('button', { name: /Settings for agent Hayate|Actions for agent Hayate/ }).click();
 await page.getByRole('menuitem', { name: 'Refresh chats', exact: true }).click(); await page.waitForTimeout(600);
 await panelOpens('"Refresh chats" with an empty feature list keeps the panel');
 assert.deepEqual(errors, []); console.log('panel under load ok');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
