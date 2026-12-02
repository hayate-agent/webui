import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
const LOOPBACK = ['127', '0', '0', '1'].join('.');
import { createDashboard } from '../server/server.mjs';

// A turn that failed (no content, stopReason "error") is shown WITH its error text, never as an empty row that only carries a time.
const page1 = [
 { id: 'u1', role: 'user', text: 'Please continue', timestamp: '2026-12-01T13:00:00Z', order: 1796130000000 },
 { id: 'a1', role: 'assistant', text: '', thinking: '', toolCalls: [], error: '503: no healthy upstream', stopReason: 'error', timestamp: '2026-12-01T13:00:05Z', order: 1796130005000 },
 { id: 'a2', role: 'assistant', text: '', thinking: '', toolCalls: [], error: 'Aborted', stopReason: 'aborted', timestamp: '2026-12-01T13:00:09Z', order: 1796130009000 },
 { id: 'a3', role: 'assistant', text: 'Fine now', timestamp: '2026-12-01T13:00:20Z', order: 1796130020000 },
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
 const rows = await page.locator('.history-viewport > div > article').evaluateAll(list => list.map(row => ({ id: row.dataset.messageId, text: row.textContent.replace(/\s+/g, ' ').trim(), failed: row.querySelectorAll('.tui-result.failed').length })));
 const byId = Object.fromEntries(rows.map(row => [row.id, row]));
 assert.match(byId.a1.text, /Error: 503: no healthy upstream/); assert.equal(byId.a1.failed, 1);
 assert.match(byId.a2.text, /Aborted/); assert.doesNotMatch(byId.a2.text, /Aborted: Aborted/); assert.equal(byId.a3.failed, 0);
 assert.ok(rows.every(row => row.text.replace(/\d\d:\d\d\s?(AM|PM)?/gi, '').trim().length > 0), `no row is only a time: ${JSON.stringify(rows)}`);
 assert.deepEqual(errors, []);
 console.log('A failed turn shows its error text, no empty rows.');
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); backend.close(); }
