import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const features = ['idempotent-stream-create', 'standalone-chats', 'session-model-v1', 'new-chat-model-v1', 'async-chat-create-v1'];
const calls = [], identities = new Set();
let ready = false, releaseStartup = false, previewPolls = 0;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = x => res.end(JSON.stringify(x));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi', name: 'PI Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features }] });
 if (req.url === '/api/workspace/agents/pi/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push(input);
  if (capability === 'projects') return out({ projects: [], features });
  if (capability === 'activity') return out({ streams: [] });
  if (input.action === 'new-chat-models') {
   assert.equal(input.async, true);
   return out(++previewPolls < 3 ? { status: 'starting', retryAfterMs: 250 } : { status: 'ready', models: [{ ref: 'a/one', reasoning: ['low'] }], current: { model: 'a/one', thinking: 'low' } });
  }
  if (input.action === 'create') {
   assert.equal(input.async, true); identities.add(input.idempotencyKey);
   if (!releaseStartup) return out({ status: 'starting', retryAfterMs: 250 });
   ready = true; return out({ id: 'created', title: 'New chat', projectId: null });
  }
  if (capability === 'streams') return out({ streams: ready ? [{ id: 'created', title: 'New chat', projectId: null }] : [], features });
  if (input.action === 'send') { assert.equal(ready, true); return out({ accepted: true }); }
  if (input.action === 'read') return out({ id: 'created', title: 'New chat', busy: false, messages: [], usage: { model: 'a/one', thinkingLevel: 'low' }, before: null });
  if (input.action === 'models') return out({ models: [], current: { model: 'a/one', thinking: 'low' } });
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
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'New chat with PI Test', exact: true }).click();
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 const input = page.getByLabel('Next project step');
 await input.pressSequentially('a single new chat', { delay: 10 });
 assert.equal(await input.inputValue(), 'a single new chat');
 await input.press('Enter');
 await page.locator('.workspace-error').filter({ hasText: 'PI is starting' }).waitFor();
 await page.waitForTimeout(600);
 assert.equal(calls.filter(c => c.action === 'send').length, 0, 'startup is not prompt acceptance');
 assert.equal(identities.size, 1);
 assert.equal(await input.inputValue(), 'a single new chat', 'draft stays until ready');
 // A reload mid-start keeps the same idempotency key and does not auto-send.
 const originalKey = [...identities][0];
 await page.reload();
 await page.getByRole('button', { name: 'New chat with PI Test', exact: true }).click();
 await input.fill('a single new chat'); releaseStartup = true;
 await input.press('Enter');
 await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === '');
 assert.equal(identities.size, 1); assert.ok(identities.has(originalKey));
 assert.equal(calls.filter(c => c.action === 'send').length, 1, 'one productive message after readiness');
 assert.deepEqual(errors, []);
 console.log('async startup: responsive typing, retained draft/reload identity, exactly one send');
} finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
