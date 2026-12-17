import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const pdf = { path: 'file:///exports/catalog.pdf', snapshotId: 'a'.repeat(64) + '.pdf' };
const plan = { path: '.plans/catalog.md', snapshotId: 'b'.repeat(64) + '.md' };
const files = new Map([[pdf.snapshotId, Buffer.from('%PDF-1.4\n' + 'x'.repeat(216388))], [plan.snapshotId, Buffer.from('# Edited plan')]]);
const links = '[Catalog PDF](' + pdf.path + ') and [Editorial plan](' + plan.path + ') and [Missing](file:///private/missing.pdf) and [Web](https://example.org)';
const text = links + '\n\n' + 'Start' + 'x'.repeat(48001) + '\n\n```mermaid\nflowchart LR\n A --> B\n```\n\n```mermaid\ninvalid diagram\n```\n\n`vanillalearn/.plans/demo.md`';
const doc = { path: '.plans/demo.md', callId: 'x'.repeat(91) };
const source = '# Original document\n\n```mermaid\nsequenceDiagram\n Alice->>Bob: Hello\n```';
let sent;
const plain = 'Only code:\n\n```js\nconst b = 2;\n```';

const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1 });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi-host', name: 'My PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/pi-host/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: ['pi-host-v1', 'pi-live-v1'] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [{ id: 'dash', title: 'Dash chat', projectId: null }, { id: 'plain', title: 'Plain chat', projectId: null }] });
    if (input.action === 'around' && input.messageId === 'm-dash') return out({ messageId: input.messageId, offset: input.textOffset, chunk: text.slice(input.textOffset), done: true });
    if (input.action === 'document-read' && input.streamId === 'dash') {
      const file = files.get(input.snapshotId), offset = input.offset;
      return out({ offset, size: file.length, version: 'v1', data: file.subarray(offset, offset + 60000).toString('base64') });
    }
    if (input.action === 'work-step' && input.streamId === 'dash' && input.callId === doc.callId) return out({ document: { path: doc.path, text: source } });
    if (input.action === 'send') { sent = input; return out({ accepted: true }); }
    if (input.action === 'read') { const id = input.id ?? input.streamId ?? 'dash'; const body = id === 'plain' ? plain : text; return out({ id, title: id === 'plain' ? 'Plain chat' : 'Dash chat', busy: false, messages: [{ id: 'm-' + id, role: 'assistant', text: body.slice(0, 40000), ...(id === 'dash' ? { truncated: true, textLength: body.length } : {}), documents: id === 'dash' ? [doc, pdf, plan] : [] }] }); }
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
  const page = await browser.newPage(); const problems = [], requested = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) problems.push(message.text().slice(0, 160)); });
  page.on('request', request => requested.push(new URL(request.url()).pathname));
  await page.goto(origin);
  await page.getByRole('button', { name: /Plain chat/ }).first().click();
  await page.locator('.bui-code-block').first().waitFor();
  assert.ok(!requested.includes('/mermaid.html'));
  assert.equal(await page.locator('.openui-block').count(), 0);
  await page.getByRole('button', { name: /Dash chat/ }).first().click();
  await page.locator('.chat-diagram iframe[data-ready]').first().waitFor({ timeout: 10000 });
  assert.ok(await page.getByText('Start' + 'x'.repeat(48001), { exact: true }).count());
  await page.locator('.chat-diagram details[open] pre', { hasText: 'invalid diagram' }).waitFor();
  assert.equal(await page.locator('a[href^="file:"], a[href^=".plans/"]').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Web', exact: true }).getAttribute('href'), 'https://example.org');
  assert.equal(await page.getByText('Missing', { exact: true }).getAttribute('href'), null);
  const overlay = page.locator('dialog.chat-document');
  for (const [label, doc] of [['Catalog PDF', pdf], ['Editorial plan', plan]]) {
    await page.getByRole('button', { name: label, exact: true }).click();
    if (doc === pdf) {
      const open = overlay.getByRole('link', { name: 'Open PDF' });
      assert.match(await open.getAttribute('href'), /^blob:/);
      assert.equal(await open.getAttribute('target'), '_blank');
      assert.equal(await open.getAttribute('href'), await overlay.getByText('Download').getAttribute('href'));
    } else await overlay.getByText('Edited plan').waitFor();
    const [download] = await Promise.all([page.waitForEvent('download'), overlay.getByText('Download').click()]);
    assert.equal(download.suggestedFilename(), doc.path.split('/').pop());
    assert.deepEqual(await readFile(await download.path()), files.get(doc.snapshotId));
    await overlay.getByText('Close', { exact: true }).click();
    await overlay.waitFor({ state: 'detached' });
  }
  await page.getByRole('button', { name: 'vanillalearn/.plans/demo.md', exact: true }).click();
  await overlay.getByText('Original document').waitFor({ timeout: 3000 });
  await overlay.locator('iframe[data-ready]').waitFor({ timeout: 10000 });
  await overlay.getByText('Edit Markdown').click();
  await overlay.getByLabel('Markdown').fill('# New version');
  await overlay.getByText('Preview', { exact: true }).click();
  await overlay.getByText('New version').waitFor();
  await overlay.getByLabel('Comment').fill('Please review');
  assert.equal(sent, undefined);
  await overlay.getByText('Send changes to agent').click();
  await overlay.waitFor({ state: 'detached', timeout: 3000 });
  assert.equal(sent.streamId, 'dash');
  assert.match(sent.text, /Please review.*# New version/s);
  assert.deepEqual(problems, []);
  console.log('Long chat, Mermaid and document browser checks passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); backend.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 50); }
