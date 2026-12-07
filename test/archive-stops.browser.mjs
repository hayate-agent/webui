// Archive / remove of a Hayate agent's chat ENDS it: the running turn is stopped first, then the chat is flagged. No refusal, no waiting.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const calls = []; let stopFails = false;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Che', capabilities: ['projects', 'streams', 'messages', 'activity'], features: ['turn-control-v1', 'stream-lifecycle-v1'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: ['turn-control-v1', 'stream-lifecycle-v1'] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input?.action === 'lifecycle') { calls.push(['lifecycle', input.streamId, input.archived ?? input.deleted]); return out({}); }
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Busy chat', projectId: null }, { id: 's2', title: 'Other chat', projectId: null }], features: ['turn-control-v1', 'stream-lifecycle-v1'] });
  if (capability === 'messages' && input?.action === 'stop') { calls.push(['stop', input.streamId]); if (stopFails) { res.writeHead(500); return res.end('{"error":"nothing running"}'); } return out({}); }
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
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Busy chat', exact: true }).first().waitFor({ timeout: 8000 });
 const choose = async (chat, item) => { const more = page.locator(`[aria-label="Settings for ${chat}"]`).first(); await more.click(); await page.getByRole('menuitem', { name: item, exact: true }).click(); };
 // Archive: stop first, then the flag.
 await choose('Busy chat', 'Archive chat');
 await page.waitForFunction(() => true); await page.waitForTimeout(500);
 assert.deepEqual(calls, [['stop', 's1'], ['lifecycle', 's1', true]], 'archive stops the turn, then archives');
 // Remove: asks once, says that the work is stopped, then stop + flag.
 calls.length = 0;
 await choose('Other chat', 'Remove chat (recoverable)');
 const dialog = page.getByRole('dialog'); await dialog.waitFor();
 assert.match(await dialog.innerText(), /Stop whatever this chat is doing/);
 await dialog.getByRole('button', { name: 'Remove', exact: true }).click(); await page.waitForTimeout(500);
 assert.deepEqual(calls, [['stop', 's2'], ['lifecycle', 's2', true]], 'remove stops the turn, then removes');
 assert.deepEqual(errors, []); console.log('archive stops ok');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
