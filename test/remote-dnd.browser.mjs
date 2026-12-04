import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Drag and drop for connected agents: a chat is dragged into one of ITS projects (and back out), whole agents are dragged into a
// new order (kept across a reload), and the page cache of recent chats is warmed before they are opened.
const calls = [];
const BASE = ['idempotent-stream-create', 'standalone-chats', 'organize-streams', 'turn-control-v1'];
let moved = false;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: BASE },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: BASE }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1];
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'streams' && input.action === 'move') { moved = input.projectId; return out({ id: input.streamId, projectId: input.projectId }); }
  if (capability === 'messages') return out({ id: input.streamId, title: 'Loose chat', messages: [{ id: 'm1', role: 'assistant', text: 'cached answer' }], readOnly: false });
  if (capability === 'projects') return out({ projects: agent === 'akira' ? [{ id: 'p1', title: 'Docs' }] : [], features: BASE });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: agent === 'akira' ? [{ id: 'r1', title: 'Loose chat', projectId: moved === false ? null : moved }] : [{ id: 'x1', title: 'Randy chat', projectId: null }], features: BASE });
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
const wait = async condition => { for (let i = 0; i < 60 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 100)); };
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.locator('[data-agent-id="akira"]').waitFor({ timeout: 8000 });
 await page.locator('[data-agent-id="randy"]').waitFor({ timeout: 8000 });
 for (const name of ['akira', 'randy']) { await page.locator(`[data-agent-id="${name}"] .workspace-agent-heading`).click(); await new Promise(resolve => setTimeout(resolve, 600)); }
 const chat = page.locator('[data-agent-id="akira"] [data-stream-id="r1"]');
 await chat.waitFor({ timeout: 8000 });
 assert.equal(await chat.getAttribute('draggable'), 'true', 'a chat of a connected agent can be dragged');

 // Warm cache: recent chats were read without being opened.
 await wait(() => calls.some(c => c.capability === 'messages' && c.streamId === 'r1'));
 assert.ok(calls.some(c => c.agent === 'akira' && c.capability === 'messages' && c.streamId === 'r1'), 'a recent chat is read ahead');

 // Chat -> project of the same agent.
 await chat.dragTo(page.locator('[data-agent-id="akira"] [data-project-id="p1"] summary'));
 await wait(() => calls.some(c => c.action === 'move'));
 const move = calls.find(c => c.action === 'move');
 assert.deepEqual([move?.agent, move?.streamId, move?.projectId], ['akira', 'r1', 'p1']);
 await page.locator('[data-agent-id="akira"] [data-project-id="p1"] [data-stream-id="r1"]').waitFor({ timeout: 5000 });

 // Chat -> out of the project again.
 calls.length = 0;
 await page.locator('[data-agent-id="akira"] [data-project-id="p1"] [data-stream-id="r1"]').dragTo(page.locator('[data-agent-id="akira"] .standalone-chats'));
 await wait(() => calls.some(c => c.action === 'move'));
 assert.equal(calls.find(c => c.action === 'move')?.projectId, null);

 // A chat of ANOTHER agent is not moved into this agent's project.
 calls.length = 0;
 await page.locator('[data-agent-id="randy"] [data-stream-id="x1"]').dragTo(page.locator('[data-agent-id="akira"] [data-project-id="p1"] summary'));
 await new Promise(resolve => setTimeout(resolve, 500));
 assert.equal(calls.some(c => c.action === 'move'), false, 'no cross-agent move');

 // Agents -> new order, also after a reload.
 const order = () => page.locator('.workspace-agent-group').evaluateAll(items => items.map(item => item.dataset.agentId));
 assert.deepEqual(await order(), ['akira', 'randy']);
 await page.locator('[data-agent-id="randy"] .workspace-agent-header').dragTo(page.locator('[data-agent-id="akira"] .workspace-agent-header'), { targetPosition: { x: 20, y: 2 } });
 await page.waitForFunction(() => document.querySelector('.workspace-agent-group')?.dataset.agentId === 'randy', null, { timeout: 5000 });
 assert.deepEqual(await order(), ['randy', 'akira']);
 await page.reload();
 await page.locator('[data-agent-id="akira"]').waitFor({ timeout: 8000 });
 assert.deepEqual(await order(), ['randy', 'akira'], 'the agent order survives a reload');
 assert.deepEqual(errors, []);
 console.log('remote drag and drop browser test passed');
} finally { await browser.close(); await dashboard.stop?.(); await new Promise(resolve => backend.close(resolve)); }
