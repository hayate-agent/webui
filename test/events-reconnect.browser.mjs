import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// The live stream of the workspace can be refused for a moment (the dashboard restarts: 502/503). A browser gives up on such an
// answer for good. The page must then connect again by itself, and the "connection interrupted" notice must go away.
let eventRequests = 0; const refuse = 2; let open;
const state = { agent: 'Central', projects: [], streams: [], settings: {} };
const backend = createServer((req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true });
 if (req.url === '/api/workspace/state') return out(state);
 if (req.url === '/api/workspace/agents') return out({ agents: [] });
 if (req.url.startsWith('/api/workspace/events')) {
  eventRequests++;
  if (eventRequests <= refuse) { res.writeHead(502, { 'content-type': 'application/json' }); return res.end('{"error":"Agent API unavailable"}'); }
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ ...state, streams: [{ id: 'late', title: 'Arrived over the live stream', projectId: null }] })}\n\n`); open = res; return;
 }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByText('Arrived over the live stream').first().waitFor({ timeout: 20000 });
 assert.ok(eventRequests > refuse, `the page connected again after being refused (${eventRequests} requests)`);
 assert.equal(await page.getByText('Workspace connection interrupted').count(), 0, 'the notice is gone once the stream is back');
 // A stream that ends later (server restart) is picked up again as well.
 const before = eventRequests; open.end();
 for (let i = 0; i < 100 && eventRequests === before; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(eventRequests > before, 'an ended stream is reconnected');
 await page.waitForFunction(() => !document.body.textContent.includes('Workspace connection interrupted'), null, { timeout: 15000 });
 assert.deepEqual(errors, []);
 console.log('Workspace stream: refused answers are retried and the notice clears.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
