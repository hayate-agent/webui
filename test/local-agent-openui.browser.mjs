import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// A dashboard that serves its OWN agent (Peter's: capability local-agent). An ```openui block in an answer must be RENDERED
// there as well, not shown as code - and it reads the tools of THAT agent through the local workspace route.
const block = n => `Status ${n}:\n\n\`\`\`openui\nroot = Stack([Metric("Open tickets ${n}", ${n}), Tag("late", "destructive")])\n\`\`\`\n\nDone ${n}.`;
const queryBlock = 'Tickets:\n\n```openui\nroot = Stack([Metric("Tickets total", data.total), Button("Explain", @ToAssistant("Explain the tickets"))])\ndata = Query("mcp__itops__itops_tickets", {}, {total: 0})\n```\n';
const answers = [...Array.from({ length: 23 }, (_, n) => block(n)), queryBlock];
const toolRequests = [], sentMessages = [];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true });
 if (req.url === '/api/workspace/agents') return out({ agents: [] });
 if (req.url === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }], settings: {} });
 if (req.url === '/api/workspace/streams/c1/messages' && req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; sentMessages.push(JSON.parse(raw)); return out({ accepted: true }); }
 if (req.url.startsWith('/api/workspace/streams/c1')) return out({ id: 'c1', title: 'Peter chat', projectId: null, messages: answers.flatMap((text, n) => [{ id: 'u' + n, role: 'user', text: 'Show me the tickets ' + n, at: n * 2 + 1 }, { id: 'a' + n, role: 'assistant', text, at: n * 2 + 2 }]), activity: null, completed: 0, read: 0 });
 if (req.url.startsWith('/api/workspace/dashboard-tools')) {
  let raw = ''; for await (const chunk of req) raw += chunk; toolRequests.push(req.method + ' ' + req.url + ' ' + raw);
  const input = req.method === 'GET' ? JSON.parse(new URL(req.url, 'http://x').searchParams.get('input')) : JSON.parse(raw);
  return out(input.op === 'list' ? { tools: [{ name: 'mcp__itops__itops_tickets', kind: 'read' }] } : { result: { total: 77 } });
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
 const page = await browser.newPage({ viewport: { width: 1180, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
 await page.locator('.openui-block[data-openui="live"]').first().waitFor({ timeout: 10000 });
 // 24 answers with a dashboard: ONE dashboard on top (the newest), a version for each answer, a chip in the history for each.
 const stage = page.locator('.dashboard-stage');
 assert.match(await stage.locator('.dashboard-stage-position').textContent(), /Version 24 of 24/);
 assert.equal(await page.locator('.workspace-content .openui-block').count(), 0, 'no dashboard inside the history');
 assert.equal(await page.locator('.openui-block[data-openui="live"]').count(), 1, 'a single live dashboard');
 // The agent's own tools: the block asks THIS dashboard's agent (list, then the declared read as a GET) and shows the answer.
 await stage.getByText('77', { exact: true }).first().waitFor({ timeout: 10000 });
 assert.ok(toolRequests.some(entry => entry.startsWith('GET ') && entry.includes('%22op%22%3A%22list%22')), 'tool list asked over the own-dashboard route: ' + toolRequests.join(' | '));
 assert.ok(toolRequests.some(entry => entry.startsWith('GET ') && entry.includes('%22readOnly%22%3Atrue') && entry.includes('mcp__itops__itops_tickets')), 'declared read polls over GET');
 // @ToAssistant: a message into THIS chat of the own agent (the local send route), not a new chat.
 await stage.getByRole('button', { name: 'Explain' }).click();
 for (let i = 0; i < 100 && !sentMessages.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
 assert.equal(sentMessages.length, 1, '@ToAssistant sent one message'); assert.equal(sentMessages[0].text, 'Explain the tickets'); assert.match(sentMessages[0].id, /^[0-9a-f-]{36}$/);
 assert.deepEqual(errors, []);
 console.log('Local agent chat: an openui block is rendered, and @ToAssistant sends into this chat.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
