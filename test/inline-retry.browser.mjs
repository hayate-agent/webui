import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const posts = [], lookups = [];
let uploads = 0, releaseFirst;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64');
let condition = 'refused';
const stream = { id: 's', title: 'Retry fixture', projectId: null };
const backend = createServer(async (req, res) => {
  const out = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Hayate agent', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (req.url !== '/api/workspace/agents/h/request') return out({}, 404);
  let raw = ''; for await (const part of req) raw += part;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: [stream, { ...stream, id: 'b', title: 'Second chat' }], features: ['turn-control-v1', 'idle-submission-v1'] });
  if (input.action === 'read') return out({ ...stream, id: input.streamId, messages: [] });
  if (input.action === 'media-chunk') { uploads++; return out({ id: 'image-token', sha256: 'hash', size: png.length }); }
  if (input.action === 'submission-status') { lookups.push(input.id); return out({ status: condition === 'accepted' ? 'accepted' : condition === 'waiting' ? 'queued' : condition === 'idle-rejected' ? 'rejected' : 'unknown' }); }
  if (input.action === 'send') {
    if (input.text === 'Delayed A') await new Promise(resolve => { releaseFirst = resolve; });
    posts.push(input);
    if (condition === 'refused') return out({ error: 'Input was not delivered. Wait for the external order to settle, or stop it, before sending an operator follow-up.', reason: 'mcp-active-order' }, 409);
    if (condition === 'unknown') return out({ error: 'Gateway disconnected' }, 502);
    if (condition === 'waiting') return out({ queued: true });
    return out({ accepted: true });
  }
  return out({}, 404);
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Retry fixture', exact: true }).first().click();
  const draft = page.getByLabel('Next project step');
  const send = async text => { await draft.fill(text); await page.getByRole('button', { name: /^Send/ }).click(); };
  const retry = page.getByRole('button', { name: 'Retry message', exact: true });
  await page.locator('input[type=file]').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: png });
  await page.locator('.ui-attachment').waitFor();
  await send('Definite refusal');
  await retry.waitFor();
  await page.locator('.workspace-error:visible').getByText(/Wait for the external order to settle/).waitFor();
  await draft.fill('Unrelated draft');
  condition = 'retry';
  await retry.focus(); await retry.press('Enter');
  await retry.waitFor({ state: 'hidden' });
  assert.equal(posts[0].attachments[0].id, 'image-token');
  assert.equal(posts[0].mode, 'steer');
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(uploads, 1, 'inline retry reuses original attachment, no re-upload');
  await page.locator('input[type=file]').setInputFiles([]);
  assert.deepEqual(lookups, [posts[0].id]);
  assert.equal(await draft.inputValue(), 'Unrelated draft');

  condition = 'unknown';
  await send('Possible acceptance');
  await retry.waitFor();
  await draft.fill('Another draft');
  await retry.click();
  await page.locator('.workspace-error:visible').getByText('Delivery is still unconfirmed. The message was not resent.', { exact: true }).waitFor();
  assert.equal(posts.length, 3);
  condition = 'accepted';
  await retry.click();
  await retry.waitFor({ state: 'hidden' });
  assert.equal(posts.length, 3, 'ack lost: no second POST');
  assert.deepEqual(lookups.slice(1), [posts[2].id, posts[2].id]);
  assert.equal(await draft.inputValue(), 'Another draft');

  condition = 'waiting';
  await page.reload(); // A fresh tab state has no retained image draft from the retry checks.
  await page.getByLabel('PI delivery mode').click();
  await page.getByRole('option', { name: 'Send when idle' }).click();
  await send('Wait until idle');
  const queued = page.getByRole('img', { name: 'Wartet, bis der Agent frei ist (Send when idle)', exact: true });
  await queued.waitFor();
  assert.equal(posts.at(-1).mode, 'idle');
  const idlePost = posts.at(-1);
  assert.equal(await draft.inputValue(), '');
  await send('Wait until idle');
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="Next project step"]')?.value === '');
  assert.equal(await page.locator('.workspace-error:visible').count(), 0, 'queued badge replaces the duplicate notice');
  assert.equal(posts.length, 4);
  await page.reload();
  await queued.waitFor();
  condition = 'idle-rejected';
  const idleReceipt = page.locator('.pending-receipt').filter({ hasText: 'Wait until idle' });
  const idleRetry = idleReceipt.getByRole('button', { name: 'Retry message' });
  await idleRetry.waitFor({ timeout: 8000 });
  await idleRetry.click();
  await idleRetry.waitFor({ state: 'hidden' });
  assert.deepEqual(posts.at(-1), idlePost);

  condition = 'unknown';
  await page.getByLabel('PI delivery mode').click();
  await page.getByRole('option', { name: 'Send when idle' }).click();
  await send('Lost idle acknowledgement');
  await page.locator('.pending-receipt').filter({ hasText: 'Lost idle acknowledgement' }).getByRole('button', { name: 'Retry message' }).waitFor();
  const sentBeforeReload = posts.length;
  await page.reload();
  await page.getByLabel('PI delivery mode').click();
  await page.getByRole('option', { name: 'Send when idle' }).click();
  await send('Lost idle acknowledgement');
  await page.locator('.workspace-error:visible').getByText('Delivery is still unconfirmed. The message was not resent.', { exact: true }).waitFor();
  assert.equal(posts.length, sentBeforeReload, 'lost idle acknowledgement after a reload cannot replay into a restarted gateway');
  // Return to A before its ACK. Sending in B does not edit A.
  condition = 'retry';
  await page.reload();
  await page.getByLabel('PI delivery mode').click();
  await page.getByRole('option', { name: 'Steer current work' }).click();
  const delayed = page.waitForRequest(req => req.postData()?.includes('Delayed A'));
  await send('Delayed A'); await delayed;
  await page.getByRole('button', { name: 'Second chat', exact: true }).first().click();
  await send('Immediate B');
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea').value === '');
  await page.getByRole('button', { name: 'Retry fixture', exact: true }).first().click();
  assert.equal(await draft.inputValue(), 'Delayed A');
  releaseFirst();
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea').value === '', null, { timeout: 5000 });
  assert.deepEqual(posts.slice(-2).map(p => p.streamId), ['b', 's']);
  console.log('inline retry: keyboard, same request, unknown held, accepted reconciled, idle queue survives reload');
} finally { await browser.close(); backend.closeAllConnections(); await dashboard.close?.(); backend.close(); }
// The dashboard's reconnect timer remains live after fixture shutdown.
process.exit(0);
