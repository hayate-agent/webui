import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Traffic on a weak line: opening the page reads NO chat in advance, and a chat that is pointed at and clicked is read ONCE
// (the hover read and the click read are the same request while it is in flight).
const reads = new Map();
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = value => res.end(JSON.stringify(value));
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (url.pathname === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'browser-live-v1': 1, 'local-agent': false, 'project-creation': false });
  if (url.pathname === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (url.pathname === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Peter', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (url.pathname === '/api/workspace/agents/h/read') {
    const capability = url.searchParams.get('capability'), input = JSON.parse(url.searchParams.get('input') ?? '{}');
    if (capability === 'projects') return out({ projects: [] });
    if (capability === 'streams') return out({ streams: ['s1', 's2', 's3', 's4', 's5', 's6'].map((id, index) => ({ id, title: `Chat ${id}`, projectId: null, updatedAt: 1000 - index })), features: ['turn-control-v1'] });
    if (capability === 'messages' && input.action === 'read') {
      reads.set(input.streamId, (reads.get(input.streamId) ?? 0) + 1);
      await new Promise(resolve => setTimeout(resolve, 600)); // a slow line: both asks overlap
      return out({ id: input.streamId, title: `Chat ${input.streamId}`, busy: false, messages: [{ id: 'm1', role: 'user', text: `hello ${input.streamId}`, timestamp: 1000 }] });
    }
    return out({});
  }
  if (url.pathname.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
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
  await page.locator('.workspace-tree').getByText('Chat s3', { exact: true }).first().waitFor();
  await page.waitForTimeout(2500);
  assert.deepEqual([...reads], [], 'opening the page reads no chat in advance');
  const row = page.locator('.workspace-tree').getByText('Chat s3', { exact: true }).first();
  await row.hover(); await row.click();
  await page.getByText('hello s3').first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(reads.get('s3'), 1, 'hover + click read the chat once');
  assert.deepEqual([...reads.keys()], ['s3'], 'no other chat was read');
  assert.deepEqual(errors, []);
  console.log('Read traffic: nothing read in advance, hover + click is one request.');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); await new Promise(resolve => backend.close(resolve)); process.exit(process.exitCode ?? 0); }
