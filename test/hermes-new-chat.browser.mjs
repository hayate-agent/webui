import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { RUN_FEATURES } from '../hermes-adapter/runs-service.mjs';

// Regression for a freshly registered Hermes agent (operator report, infra-dev):
//  1) choosing the agent for a new chat must not show 'Loading conversations…' while its conversation list is still on the way;
//  2) an agent whose features are unknown (connector offline) must not be reported as 'Target does not support safe stream creation'.
const calls = []; let releaseList, listHeld = Promise.resolve();
const holdList = () => { listHeld = new Promise(resolve => { releaseList = resolve; }); };
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'miles', name: "Miles O'Brien", capabilities: ['projects', 'streams', 'messages', 'activity'], features: RUN_FEATURES },
  { id: 'ghost', name: 'Offline Hermes', capabilities: ['projects', 'streams', 'messages', 'activity'], features: [] }] });
 const match = /^\/api\/workspace\/agents\/(miles|ghost)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1];
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (agent === 'ghost') { res.writeHead(502); return res.end('{"error":"agent offline"}'); }
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'projects') { await listHeld; return out({ projects: [], features: RUN_FEATURES }); }
  if (capability === 'streams' && input.action === 'create') return out({ id: 'r1', title: input.title, projectId: null });
  if (capability === 'streams' && (!input.action || input.action === 'list')) { await listHeld; return out({ streams: calls.some(c => c.action === 'create') ? [{ id: 'r1', title: 'Hallo', projectId: null }] : [], features: RUN_FEATURES }); }
  if (capability === 'streams') return out({});
  if (input.action === 'send') return out({ accepted: true });
  if (input.action === 'read') return out({ id: 'r1', title: 'Hallo', busy: true, messages: [{ id: 'm1', role: 'user', text: 'Hallo Miles', at: 1 }] });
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
const start = async (page, name) => {
 await page.goto(origin);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
 await page.getByRole('option', { name, exact: true }).click();
};
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));

 // 1) The conversation list is still held: the new chat is ready to type into, no 'Loading conversations…'.
 await page.goto(origin);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 holdList();
 await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
 await page.getByRole('option', { name: "Miles O'Brien", exact: true }).click();
 await page.getByLabel('Next project step').waitFor({ timeout: 8000 });
 assert.equal(await page.getByText('Loading conversations…').count(), 0, 'a new chat never waits for the conversation list');
 releaseList();
 await page.getByLabel('Next project step').fill('Hallo Miles');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === '', null, { timeout: 8000 });
 assert.ok(calls.some(c => c.agent === 'miles' && c.capability === 'streams' && c.action === 'create'), 'the new chat is created');
 assert.ok(calls.some(c => c.agent === 'miles' && c.action === 'send' && c.text === 'Hallo Miles'), 'the first message is sent');

 // 2) An agent whose features are unknown (connector offline): honest message, nothing created.
 const page2 = await browser.newPage(); page2.on('pageerror', error => errors.push(error.message));
 await start(page2, 'Offline Hermes');
 await page2.getByLabel('Next project step').waitFor({ timeout: 8000 });
 await page2.getByLabel('Next project step').fill('Hallo?');
 await page2.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page2.locator('p', { hasText: /Offline Hermes is not reachable right now/ }).first().waitFor({ timeout: 8000 });
 assert.equal(await page2.getByText('Target does not support safe stream creation').count(), 0, 'no misleading capability error');
 assert.equal(calls.filter(c => c.agent === 'ghost' && c.action === 'create').length, 0, 'nothing is created for an unreachable agent');

 assert.deepEqual(errors, []);
 console.log('Hermes new chat: opens without waiting for conversations; an offline agent is reported as unreachable, not as unsupported.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
