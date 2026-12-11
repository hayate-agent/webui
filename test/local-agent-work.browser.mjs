import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// A dashboard that serves its OWN agent (Peter's) shows the Agents panel exactly like a relayed agent: the list of what the agent does,
// the step output on click - with no extra configuration. An older agent without the routes gets no panel.
const mode = process.argv.includes('--old') ? 'old' : process.argv.includes('--nostep') ? 'nostep' : 'new';
const asked = [];
const record = { id: 'turn', source: 'turn', state: 'active', goal: 'Run the tests', updatedAt: 5, hiddenTasks: 0, tasks: [{ id: 'b', label: 'bash: npm test', state: 'completed' }] };
const backend = createServer((req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = (value, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
 const url = new URL(req.url, 'http://x');
 if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (url.pathname === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true, ...(mode === 'new' ? { 'local-work-v1': 1, 'local-work-step-v1': 1 } : mode === 'nostep' ? { 'local-work-v1': 1 } : {}) });
 if (url.pathname === '/api/workspace/agents') return out({ agents: [] });
 if (url.pathname === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }, { id: 'c2', title: 'Quiet chat', projectId: null, updatedAt: 0, completed: 0, read: 0, activity: null }], settings: {} });
 if (url.pathname === '/api/workspace/streams/c1/work') { asked.push(url.pathname); return out({ records: [record], total: 1 }); }
 if (url.pathname === '/api/workspace/streams/c2/work') { asked.push(url.pathname); return out({ records: [], total: 0 }); }
 if (url.pathname === '/api/workspace/streams/c1/work-step') { asked.push(url.pathname + url.search); return out({ id: 'b', label: 'bash: npm test', state: 'completed', input: 'npm test', output: '12 passed', truncated: false }); }
 if (url.pathname.startsWith('/api/workspace/streams/')) return out({ id: url.pathname.split('/').pop(), title: 'chat', usage: null, messages: [{ id: 'm1', role: 'user', text: 'hello', at: 1000 }], activity: null, completed: 0, read: 0 });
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
 await page.goto(origin);
 const panel = page.locator('.work-panel');
 if (mode === 'old') {
  await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
  await page.locator('.workspace-content').first().waitFor(); await page.waitForTimeout(600);
  assert.equal(await panel.isHidden(), true, 'no routes, no panel'); assert.deepEqual(asked, [], 'and nothing was asked');
  assert.deepEqual(errors, []); console.log('Local agent work: an older agent gets no panel and no request.'); process.exit(0);
 }
 if (mode === 'nostep') {
  // An agent that lists work but does not announce the step route: the steps are listed, never openable, and nothing is asked.
  await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
  await panel.waitFor({ state: 'visible', timeout: 8000 }); await panel.locator('.work-card').first().click();
  const detail = panel.locator('.work-panel-inline'); await detail.waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await detail.locator('.work-detail-step').count(), 1); assert.equal(await detail.locator('.work-detail-step-open').count(), 0, 'no output button');
  assert.equal(asked.filter(path => path.includes('work-step')).length, 0, 'no step request');
  console.log('Local agent work: step output only when the own dashboard announces it.'); process.exit(0);
 }
 await page.getByRole('button', { name: 'Quiet chat', exact: true }).first().click();
 await panel.getByText('No active chat turn', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
 assert.equal(await panel.locator('.work-panel-heading').first().textContent(), 'Main thread');
 assert.equal(await panel.locator('.work-card').count(), 0, 'idle chat has no run cards');
 await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
 const card = panel.locator('.work-card').filter({ hasText: 'Run the tests' });
 await card.waitFor({ state: 'visible', timeout: 8000 });
 assert.match(await card.textContent(), /npm test/);
 await card.click();
 const detail = panel.locator('.work-panel-inline'); await detail.waitFor({ state: 'visible', timeout: 4000 });
 assert.equal(await page.getByRole('dialog').count(), 0, 'opening details does not show a dialog');
 await detail.locator('.work-detail-step-open').first().click();
 await detail.getByText('12 passed').waitFor({ timeout: 4000 });
 assert.ok(asked.includes('/api/workspace/streams/c1/work-step?run=turn&call=b'), `the step was asked over the own route: ${asked}`);
 assert.deepEqual(errors, []); console.log('Local agent work: the Agents panel and the step output work on the own dashboard, like for a relayed agent.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
