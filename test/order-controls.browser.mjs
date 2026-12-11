// An older agent can return only legacy chat Orders and still advertise their controls.
// Keep the Agents view available, without showing legacy Order cards or sending Order commands.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const legacy = process.argv.includes('--legacy');
const records = [
  { id: 'order-held', source: 'main', state: 'open', goal: 'Legacy Order waiting for clarification', updatedAt: 3, hiddenTasks: 0, tasks: [], runtime: 'paused', orderId: 'held', actions: ['start'], question: 'Continue?' },
  { id: 'order-open', kind: 'order', source: 'order', state: 'open', goal: 'Legacy Order in progress', updatedAt: 2, hiddenTasks: 0, tasks: [], orderId: 'open', actions: ['stop'] },
  { id: 'order-returned', source: 'turn', state: 'returned', goal: 'Legacy waiting task', updatedAt: 1, hiddenTasks: 0, tasks: [], orderId: 'wait', actions: ['stop', 'done'] },
];
const commands = [];
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'AgentOS chat', projectId: null }], features: legacy ? ['work-list-v1'] : ['work-list-v1', 'order-control-v1'] });
    if (input.action === 'work') return out({ records, total: records.length });
    if (input.action === 'order') { commands.push(input); return out({ accepted: false }); }
    if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
    return out({});
  }
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer();
await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${reserve.address().port}`;
await new Promise(resolve => reserve.close(resolve));
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  const work = page.waitForResponse(response => response.ok() && response.url().endsWith('/api/workspace/agents/h/request') && response.request().postDataJSON().input?.action === 'work');
  await page.getByRole('button', { name: 'AgentOS chat', exact: true }).first().click();
  assert.deepEqual((await (await work).json()).records, records, 'the work endpoint supplied actual Order records');
  // Wait for a second work refresh: absence must hold after processing the first response, not merely before rendering.
  await page.waitForResponse(response => response.ok() && response.url().endsWith('/api/workspace/agents/h/request') && response.request().postDataJSON().input?.action === 'work', { timeout: 10000 });
  const panel = page.locator('.work-panel');
  assert.equal(await panel.isVisible(), true, 'Agents is visible even without active runs');
  assert.equal(await panel.locator('.work-panel-heading').first().textContent(), 'Main thread');
  assert.equal(await panel.getByText('No active chat turn', { exact: true }).isVisible(), true);
  assert.equal(await panel.locator('.work-card, [data-order-action]').count(), 0);
  assert.deepEqual(commands, []);
  assert.deepEqual(errors, []);
  console.log('legacy Orders are hidden in the right pane', legacy ? '(no controls advertised)' : '(controls advertised)');
} finally {
  await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close();
}
