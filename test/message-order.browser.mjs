import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// What the operator sees must be time order: a message typed while the agent worked belongs where it was
// typed, not below the results that were appended later. Initial page, later reads and the order after a
// reload must all agree (the bug was "right only after a full page refresh").
const T = Date.UTC(2026, 10, 29, 14, 10, 0);
const iso = ms => new Date(ms).toISOString();
const page1 = [
 { id: 'u1', role: 'user', text: 'First question', timestamp: iso(T), order: T },
 { id: 'a1', role: 'assistant', text: 'Working on it', timestamp: iso(T + 29000), order: T + 5000 },
 { id: 'r1', role: 'toolResult', toolName: 'bash', text: 'tool output', timestamp: iso(T + 30072), order: T + 30072 },
 { id: 'u2', role: 'user', text: 'Typed while it worked', timestamp: iso(T + 30083), order: T + 27898 },
 { id: 'a2', role: 'assistant', text: 'Final answer', timestamp: iso(T + 47000), order: T + 47000 },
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
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1180, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Order chat', exact: true }).first().click();
 await page.getByText('Final answer').waitFor();
 const shown = () => page.locator('.history-viewport > div > article').evaluateAll(rows => rows.map(row => row.textContent.replace(/\s+/g, ' ').trim()));
 const expected = ['First question', 'Working on it', 'Typed while it worked', 'tool output', 'Final answer'];
 const order = async () => { const rows = await shown(); return expected.map(text => rows.findIndex(row => row.includes(text))); };
 const positions = await order();
 assert.ok(positions.every(index => index >= 0), `all messages are shown (${positions})`);
 assert.deepEqual(positions, [...positions].sort((a, b) => a - b), `time order on screen: ${JSON.stringify(await shown())}`);
 // A later read (what polling / reconnect does) must not bring the wrong order back.
 const before = reads; await page.getByRole('button', { name: 'Order chat', exact: true }).first().click();
 await page.waitForTimeout(600);
 const again = await order(); assert.deepEqual(again, [...again].sort((a, b) => a - b), 'order is stable after another read');
 assert.deepEqual(errors, []);
 console.log('Message order: a message typed while the agent worked is shown where it was typed, also after re-reads.');
} finally { await browser.close(); await dashboard.stop?.(); backend.close(); }
