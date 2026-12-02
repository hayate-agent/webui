import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// A dashboard that serves its OWN agent (Peter's: capability local-agent): the chat comes from /api/workspace/streams/:id,
// the chat list carries no messages. The rail of sent messages and the model/reasoning header must work there too.
const messages = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, role: i % 4 === 0 ? 'user' : 'assistant', text: i % 4 === 0 ? `Question ${i}` : `Answer ${i}`, at: Date.UTC(2026, 11, 1, 8, i) }));
const usage = { totals: { input: 2000, output: 300, cacheRead: 9000, cost: 0.42 }, tokens: 11000, model: 'anthropic/claude-opus-x', thinkingLevel: 'high' };
const backend = createServer((req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true });
 if (req.url === '/api/workspace/agents') return out({ agents: [] });
 if (req.url === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }], settings: {} });
 if (req.url.startsWith('/api/workspace/streams/c1')) return out({ id: 'c1', title: 'Peter chat', projectId: null, usage, messages, activity: null, completed: 0, read: 0 });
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
 const rail = page.getByRole('navigation', { name: 'Messages I sent' });
 await rail.locator('.timeline-rail-dot').first().waitFor({ timeout: 8000 });
 assert.equal(await rail.locator('.timeline-rail-dot').count(), 15, 'a circle per sent message of the chat (60 messages, every 4th is mine)');
 const meter = await page.locator('[data-context-meter]').textContent();
 assert.ok(meter.includes('anthropic/claude-opus-x · high'), `model and reasoning in the header: ${meter}`);
 assert.deepEqual(errors, []);
 console.log('Local agent chat: rail of sent messages and the model/reasoning header are there.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
