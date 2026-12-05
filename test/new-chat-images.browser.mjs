import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { validPng } from './image-fixture.mjs';

// A fresh composer must send an IMAGE-ONLY first message, not require a text
// message to create a stream before enabling attachments. Cover both routes.
const png = Buffer.from(validPng, 'base64');
for (const remote of [false, true]) {
 let created = 0, uploaded = 0, sent;
 const stream = { id: 'fresh', title: 'Image chat', projectId: null, features: ['image-prompt-v1'] };
 const backend = createServer(async (req, res) => {
  const out = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, ...(remote ? { 'agent-hub': 1, 'local-agent': false } : {}) });
  if (req.url === '/api/workspace/state') return out({ agent: 'Local', projects: [], streams: created && !remote ? [stream] : [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const upload = () => { uploaded++; return out({ id: 'image-token', sha256: 'hash', size: png.length }); };
  if (req.url === '/api/workspace/agents/pi/request') {
   const { capability, input } = body;
   if (capability === 'projects') return out({ projects: [] });
   if (capability === 'activity') return out({ streams: [] });
   if (capability === 'streams' && input.action === 'create') { created++; return out(stream); }
   if (capability === 'streams') return out({ streams: created ? [stream] : [], features: ['standalone-chats', 'idempotent-stream-create'] });
   if (input.action === 'media-chunk') return upload();
   if (input.action === 'send') { sent = input; return out({ accepted: true }); }
   if (input.action === 'read') return out({ messages: [], busy: false });
  }
  if (req.url === '/api/workspace/streams' && req.method === 'POST') { created++; return out(stream); }
  if (req.url === '/api/workspace/streams/fresh/media') return upload();
  if (req.url === '/api/workspace/streams/fresh/messages') { sent = body; return out({ accepted: true }); }
  res.writeHead(404); res.end('{}');
 });
 await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
 const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
 const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
 const origin = `http://127.0.0.1:${port}`;
 const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
 const browser = await chromium.launch({ headless: true });
 try {
  const page = await browser.newPage();
  await page.goto(origin);
  await page.getByLabel('Next project step').waitFor();
  if (remote) {
   await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
   await page.getByRole('option', { name: 'PI host', exact: true }).click();
  }
  await page.locator('input[type=file]').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: png });
  await page.locator('.ui-attachment').waitFor();
  assert.equal(created, 0, 'adding an image does not create a session');
  assert.equal(await page.getByLabel('Next project step').inputValue(), '');
  // Creating the stream switches draft keys before the asynchronous send finishes.
  // Wait for the actual delivery response, not merely the old preview disappearing.
  const delivered = page.waitForResponse(response => remote
   ? response.url().endsWith('/api/workspace/agents/pi/request') && response.request().postDataJSON()?.input?.action === 'send'
   : response.url().endsWith('/api/workspace/streams/fresh/messages'), { timeout: 10000 });
  await page.locator('.bui-composer button[type=submit]').click();
  assert.equal((await delivered).status(), 200);
  await page.waitForFunction(() => !document.querySelector('.ui-attachment'));
  assert.equal(created, 1, 'exactly one new chat');
  assert.equal(uploaded, 1, 'image reaches the new chat');
  assert.equal(sent.text, '', 'no dummy text message needed');
  assert.equal(sent.attachments[0].id, 'image-token');
  console.log(`new-chat-images ${remote ? 'remote' : 'local'} ok`);
 } finally {
  await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
 }
}
