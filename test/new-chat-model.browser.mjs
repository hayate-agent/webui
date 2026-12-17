import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

let current = { model: 'a/one', thinking: 'low' }, created = false, failCreate = 2;
const calls = [];
let reads = 0, holdRead = false, releaseRead, releaseModel, holdNextModel = false;
let readStarted, modelStarted, readFinished, nextModelStarted;
const readCompleted = new Promise(resolve => { readFinished = resolve; });
const readWaiting = new Promise(resolve => { readStarted = resolve; });
const modelWaiting = new Promise(resolve => { modelStarted = resolve; });
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = x => res.end(JSON.stringify(x));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (input.action !== 'list' && input.action !== 'read') calls.push(input);
    if (capability === 'projects') return out({ projects: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams' && input.action === 'create') { if (failCreate) { failCreate--; res.writeHead(502); return res.end('{"error":"transient"}'); } created = true; return out({ id: 's1', title: input.title, projectId: null }); }
    if (capability === 'streams' && input.action === 'directories') {
      if (!input.path) return out({ roots: ['/work'], defaultCwd: '/work/base' });
      const atRoot = input.path === '/work';
      return out({ directory: input.path, parent: atRoot ? null : '/work', entries: atRoot ? [{ name: 'child', path: '/work/child' }] : [] });
    }
    if (capability === 'streams') return out({ streams: created ? [{ id: 's1', title: 'New chat', projectId: null }] : [], features: ['session-model-v1', 'idempotent-stream-create', 'standalone-chats', 'working-directory-v1'] });
    if (input.action === 'models') return out({ models: [{ ref: 'a/one', reasoning: ['low', 'high'] }, { ref: 'b/two', reasoning: ['low', 'high'] }], current });
    if (input.action === 'model') { if (input.model === 'b/two' || holdNextModel) { holdNextModel = false; if (input.model === 'b/two') modelStarted(); else nextModelStarted(); await new Promise(resolve => { releaseModel = resolve; }); } current = { model: input.model ?? current.model, thinking: input.thinking ?? current.thinking }; return out({ current }); }
    if (input.action === 'read') { reads++; const usage = { model: current.model, thinkingLevel: current.thinking }; if (holdRead) { holdRead = false; readStarted(); await new Promise(resolve => { releaseRead = resolve; }); res.once('finish', readFinished); } return out({ id: 's1', title: 'New chat', busy: false, usage, messages: [], before: null }); }
    if (input.action === 'send') return out({ accepted: true });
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
  const page = await browser.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'New chat with PI host' }).click();
  await page.getByRole('button', { name: 'Choose working directory (optional)' }).filter({ hasText: '/work/base' }).waitFor();
  await page.getByRole('button', { name: 'Choose working directory (optional)' }).click();
  const folderDialog = page.getByRole('dialog', { name: 'Choose working directory' });
  await folderDialog.getByRole('button', { name: 'child/' }).click();
  await folderDialog.getByRole('button', { name: 'Use this folder' }).click();
  await page.getByRole('button', { name: 'Choose model and effort' }).click();
  await page.getByRole('button', { name: 'Choose model and effort' }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Choose model and effort"]')?.disabled);
  const pending = calls.find(c => c.action === 'create');
  await page.reload();
  await page.getByRole('button', { name: 'New chat with PI host' }).click();
  await page.getByRole('button', { name: 'Choose working directory (optional)' }).filter({ hasText: '/work/child' }).waitFor();
  const restored = await page.evaluate(() => JSON.parse(sessionStorage.getItem('workspace.model-create:h:')));
  assert.equal(restored.creationKey, pending.idempotencyKey, 'reload preserves the unresolved creation key');
  assert.equal(restored.cwd, '/work/child', 'displayed folder agrees with the pending create');
  await page.getByRole('button', { name: 'Choose model and effort' }).click();
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Choose model and effort"]')?.disabled);
  assert.equal(calls.filter(c => c.action === 'create')[1]?.idempotencyKey, pending.idempotencyKey, 'unchanged retry reuses creation key');
  assert.equal(calls.filter(c => c.action === 'create')[1]?.cwd, '/work/child', 'unchanged retry uses displayed folder');
  await page.getByRole('button', { name: 'Choose working directory (optional)' }).click();
  await folderDialog.getByRole('button', { name: '↑ Parent', exact: true }).click();
  await folderDialog.getByRole('button', { name: 'Use this folder' }).click();
  const folderButton = page.getByRole('button', { name: 'Choose working directory (optional)' });
  await folderButton.filter({ hasText: /^📁 \/work$/ }).waitFor();
  const displayedFolder = (await folderButton.textContent()).trim();
  assert.equal(displayedFolder, '📁 /work', 'display reflects the newly selected folder');
  await page.getByRole('button', { name: 'Choose model and effort' }).click();
  await page.getByRole('option', { name: /b\/two/ }).waitFor();
  assert.equal(await folderDialog.isVisible(), false, 'model picker does not reopen folder picker');
  const creates = calls.filter(c => c.action === 'create');
  assert.equal(creates[0]?.cwd, '/work/child');
  assert.equal(`📁 ${creates[2]?.cwd}`, displayedFolder, 'created folder matches the displayed folder');
  assert.notEqual(creates[0]?.idempotencyKey, creates[2]?.idempotencyKey, 'changed folder uses a new creation key');
  holdRead = true;
  await Promise.race([readWaiting, new Promise((_, reject) => setTimeout(() => reject(Error('refresh did not start')), 12000))]);
  if (!await page.getByRole('option', { name: /b\/two/ }).isVisible()) await page.locator('[data-model-picker]').click();
  await page.getByRole('option', { name: /b\/two/ }).click();
  await modelWaiting;
  await page.keyboard.press('Escape');
  const composer = page.locator('.ui-composer-host textarea');
  await composer.fill('hello');
  await composer.press('Enter');
  await page.locator('.ui-composer-host form').evaluate(form => form.requestSubmit());
  assert.equal(calls.filter(c => c.action === 'send').length, 0, 'pending model apply blocks keyboard and programmatic sends');
  releaseModel();
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('b/two'));
  releaseRead();
  await readCompleted;
  await page.waitForTimeout(200);
  assert.match(await page.locator('[data-model-picker]').textContent(), /b\/two/, 'older read cannot overwrite confirmed model');
  await page.locator('[data-model-picker]').click();
  await page.getByRole('radio', { name: 'high', exact: true }).click();
  assert.equal(calls.filter(c => c.action === 'send').length, 0);
  assert.deepEqual(current, { model: 'b/two', thinking: 'high' });
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('high'));
  await page.keyboard.press('Escape');
  await page.locator('.ui-composer-host textarea').fill('hello');
  await page.locator('.ui-composer-host textarea').press('Enter');
  await page.waitForFunction(() => document.querySelector('.ui-composer-host textarea')?.value === '');
  assert.equal(calls.filter(c => c.action === 'create').length, 3, 'two failed creates and one successful retry');
  assert.equal(calls.find(c => c.action === 'send')?.streamId, 's1');
  assert.ok(calls.filter(c => c.action === 'model').every(c => c.streamId === 's1'), 'model changes target the newly created stream');
  assert.ok(calls.findIndex(c => c.action === 'model' && c.thinking === 'high') < calls.findIndex(c => c.action === 'send'));
  holdNextModel = true;
  const nextModelWaiting = new Promise(resolve => { nextModelStarted = resolve; });
  await page.locator('[data-model-picker]').click();
  await page.getByRole('radio', { name: 'low', exact: true }).click();
  await nextModelWaiting;
  await page.keyboard.press('Escape');
  await composer.fill('second');
  await composer.press('Enter');
  await page.locator('.ui-composer-host form').evaluate(form => form.requestSubmit());
  assert.equal(calls.filter(c => c.action === 'send').length, 1, 'pending apply blocks sends in the current chat too');
  releaseModel();
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('low'));
  await composer.press('Enter');
  await page.waitForFunction(() => document.querySelector('.ui-composer-host textarea')?.value === '');
  assert.equal(calls.filter(c => c.action === 'send').length, 2);
  // Energy: a read that brings the same model and usage keeps the meter as it is (no new markup per refresh); its picker still
  // acts on the chat as it is now, and a real change still repaints it.
  const meterBefore = await page.locator('[data-context-meter]').evaluate(node => { window.keptMeter = node; return node.textContent; });
  const readsBefore = reads;
  for (let deadline = Date.now() + 15000; reads < readsBefore + 1 && Date.now() < deadline;) await page.waitForTimeout(100);
  assert.ok(reads > readsBefore, 'the chat was read again');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.keptMeter.isConnected), true, 'an unchanged meter is not rebuilt');
  assert.equal(await page.locator('[data-context-meter]').textContent(), meterBefore);
  await page.locator('[data-model-picker]').click();
  await page.getByRole('radio', { name: 'high', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('high'));
  assert.deepEqual(current, { model: 'b/two', thinking: 'high' }, 'the kept meter\'s picker changes the current chat');
  assert.equal(calls.filter(c => c.action === 'model').at(-1)?.streamId, 's1');
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  console.log('new-chat model and effort selected before first message');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
