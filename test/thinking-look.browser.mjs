import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
const LOOPBACK = ['127', '0', '0', '1'].join('.');
import { createDashboard } from '../server/server.mjs';

// Thinking steps: **bold** is shown as emphasis (no asterisks), a thinking-only step is one compact line.
const page1 = [
 { id: 'u1', role: 'user', text: 'Please continue', timestamp: '2026-12-01T13:00:00Z', order: 1796130000000 },
 { id: 't1', role: 'assistant', text: '', thinking: '**Checking changed source runs**', toolCalls: [], timestamp: '2026-12-01T13:00:05Z', order: 1796130005000 },
 { id: 't2', role: 'assistant', text: '', thinking: '**Filtering event schedule**\nand a <b>tag</b> * alone', toolCalls: [], timestamp: '2026-12-01T13:00:09Z', order: 1796130009000 },
 { id: 'a3', role: 'assistant', text: 'Fine now', thinking: '**Why**', timestamp: '2026-12-01T13:00:20Z', order: 1796130020000 },
];
let reads = 0;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/pi/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: ['pi-host-v1', 'pi-live-v1'] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: [{ id: 's', title: 'Order chat', projectId: null }], features: ['pi-host-v1', 'pi-live-v1'] });
  if (input.action === 'read') { reads++; return out({ id: 's', title: 'Order chat', busy: false, messages: page1, before: null }); }
  return out({});
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, LOOPBACK, resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, LOOPBACK, resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://${LOOPBACK}:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://${LOOPBACK}:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Order chat', exact: true }).first().click();
 await page.getByText('Fine now').waitFor();
 const info = await page.locator('.history-viewport > div > article').evaluateAll(list => list.map(row => ({ id: row.dataset.messageId, text: row.textContent, time: row.querySelectorAll('time.tui-time').length, bold: [...row.querySelectorAll('.tui-thinking strong')].map(node => node.textContent), quiet: row.classList.contains('thinking-only'), title: row.title, height: Math.round(row.getBoundingClientRect().height) })));
 const byId = Object.fromEntries(info.map(row => [row.id, row]));
 for (const id of ['t1', 't2', 'a3']) assert.ok(!byId[id].text.includes('**'), `${id} shows no asterisks: ${byId[id].text}`);
 assert.deepEqual(byId.t1.bold, ['Checking changed source runs']); assert.deepEqual(byId.t2.bold, ['Filtering event schedule']); assert.deepEqual(byId.a3.bold, ['Why']);
 assert.match(byId.t2.text, /<b>tag<\/b> \* alone/, 'other text stays literal (escaped, no HTML)');
 assert.equal(await page.locator('article[data-message-id="t2"] b').count(), 0);
 // A step of thinking alone is a quiet line: no row of its own for the time (it is the tooltip); an answer keeps its time.
 assert.ok(byId.t1.quiet && byId.t2.quiet && !byId.a3.quiet); assert.equal(byId.t1.time, 0); assert.equal(byId.t2.time, 0); assert.equal(byId.a3.time, 1);
 assert.match(byId.t1.title, /\d/); assert.ok(byId.t1.height < 40, `a thinking line is compact, got ${byId.t1.height}px`);
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 assert.deepEqual(errors, []);
 console.log('Thinking shows emphasis without asterisks and takes no extra time row.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
