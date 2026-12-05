// The chat header's model is a button for agents that announce `session-model-v1`: it opens a searchable list and the reasoning levels,
// a choice reaches the agent as ONE neutral request, the header shows what the agent confirms, a refusal is shown and changes nothing.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const MODELS = [
  { ref: 'anthropic/claude-opus', reasoning: ['off', 'minimal', 'low', 'medium', 'high'] },
  { ref: 'openai/gpt-5', reasoning: ['off', 'low', 'high', 'xhigh'] },
  { ref: 'local/plain', reasoning: ['off'] },
];
let current = { model: 'anthropic/claude-opus', thinking: 'medium' };
const asked = []; let refuse = false;
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Chat one', projectId: null }, { id: 'old', title: 'Old chat', projectId: null }], features: process.argv.includes('--old-agent') ? [] : ['session-model-v1'] });
    if (input.action === 'models') { asked.push(input); return out({ models: MODELS, current }); }
    if (input.action === 'model') {
      asked.push(input);
      if (refuse) { res.statusCode = 409; return out({ error: 'The session is working: stop it or wait', code: 'busy' }); }
      current = { model: input.model ?? current.model, thinking: input.thinking ?? current.thinking }; return out({ current });
    }
    if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, readOnly: input.streamId === 'old', usage: { model: current.model, thinkingLevel: current.thinking, percent: 12, contextWindow: 200000, totals: {} }, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
  await page.getByRole('button', { name: 'Chat one', exact: true }).first().click();
  if (process.argv.includes('--old-agent')) {
    // An agent that does not announce `session-model-v1` shows its model as plain text and is never asked for a list.
    await page.locator('[data-context-meter]').waitFor({ timeout: 9000 });
    assert.equal(await page.locator('[data-model-picker]').count(), 0, 'no picker without the feature');
    assert.equal(asked.length, 0); assert.deepEqual(errors, []);
    console.log('session model: an agent without the feature has no picker'); process.exit(0);
  }
  const trigger = page.locator('[data-model-picker]');
  await trigger.waitFor({ timeout: 9000 });
  assert.equal((await trigger.textContent()).trim(), 'anthropic/claude-opus · medium', 'the header shows the model and level');
  await trigger.click();
  await trigger.evaluate(element => { window.originalModelTrigger = element; });
  const picker = page.locator('.model-picker'); await picker.waitFor({ timeout: 4000 });
  await page.getByRole('option').first().waitFor();
  assert.deepEqual(await page.getByRole('option').allTextContents().then(list => list.map(t => t.replace('reasoning', ''))), ['anthropic/claude-opus', 'openai/gpt-5', 'local/plain']);
  assert.equal(await page.getByRole('option', { name: /claude-opus/ }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(await page.getByRole('radio').allTextContents(), ['off', 'minimal', 'low', 'medium', 'high']);
  assert.equal(await page.getByRole('radio', { name: 'medium', exact: true }).getAttribute('aria-checked'), 'true');
  // Search narrows the list.
  await page.getByRole('searchbox', { name: 'Search models' }).fill('gpt');
  assert.deepEqual(await page.getByRole('option').count(), 1);
  // Choosing a model whose levels do not include "medium": ONE request, level drops to the nearest lower one.
  await page.getByRole('option', { name: /gpt-5/ }).click();
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('openai/gpt-5'));
  assert.deepEqual(asked.filter(a => a.action === 'model'), [{ action: 'model', streamId: 's1', model: 'openai/gpt-5', thinking: 'low' }]);
  assert.equal((await trigger.textContent()).trim(), 'openai/gpt-5 · low');
  await page.waitForTimeout(300);
  assert.equal(await trigger.evaluate(element => element === window.originalModelTrigger && element.isConnected), true, 'the picker retains its anchor after a choice');
  const anchorBox = await trigger.boundingBox(), pickerBox = await picker.boundingBox();
  assert.ok(pickerBox.x > 0 && Math.abs(pickerBox.x - anchorBox.x) < 40, 'the picker stays anchored to the header');
  assert.deepEqual(await page.getByRole('radio').allTextContents(), ['off', 'low', 'high', 'xhigh'], 'the levels follow the new model');
  // A level of the same model: only the level is sent.
  await page.getByRole('radio', { name: 'high', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('· high'));
  assert.deepEqual(asked.filter(a => a.action === 'model').at(-1), { action: 'model', streamId: 's1', thinking: 'high' });
  // A refusal is shown, nothing changes.
  refuse = true; const before = asked.length;
  await page.getByRole('radio', { name: 'low', exact: true }).click();
  await page.getByRole('alert').waitFor();
  assert.match(await page.getByRole('alert').textContent(), /stop it or wait/);
  assert.equal((await trigger.textContent()).trim(), 'openai/gpt-5 · high'); assert.equal(asked.length, before + 1);
  refuse = false;
  // Escape closes; the choice stays after reload of the chat.
  await page.keyboard.press('Escape'); await picker.waitFor({ state: 'detached', timeout: 3000 });
  // A saved (read-only) chat has no picker.
  await page.getByRole('button', { name: 'Old chat', exact: true }).first().click();
  await page.locator('.workspace-content').first().waitFor(); await page.waitForTimeout(500);
  assert.equal(await page.locator('[data-model-picker]').count(), 0, 'a saved chat cannot switch its model');
  const dot = page.locator('.agent-connection-dot');
  assert.equal(await dot.getAttribute('data-state'), 'disconnected', 'saved history has no live owner');
  // Hold authoritative reads: the cached page must initialize its own indicator,
  // not reuse the previous conversation's connection state or tooltip.
  const heldReads = [];
  await page.route('**/api/workspace/agents/h/request', route => {
    const input = route.request().postDataJSON()?.input;
    if (input?.action === 'read') heldReads.push(route);
    else void route.continue();
  });
  await page.getByRole('button', { name: 'Chat one', exact: true }).first().click();
  await page.waitForFunction(() => document.querySelector('.agent-connection-dot')?.dataset.state === 'connected');
  assert.match(await dot.getAttribute('aria-label'), /Agent connected/);
  while (heldReads.length) await heldReads.shift().continue();
  await page.getByRole('button', { name: 'Old chat', exact: true }).first().click();
  await page.waitForFunction(() => document.querySelector('.agent-connection-dot')?.dataset.state === 'disconnected');
  assert.match(await dot.getAttribute('title'), /Saved history/);
  while (heldReads.length) await heldReads.shift().continue();
  await page.unroute('**/api/workspace/agents/h/request');
  assert.deepEqual(errors, []);
  if (process.env.SHOT) { await page.getByRole('button', { name: 'Chat one', exact: true }).first().click(); await page.locator('[data-model-picker]').click(); await page.getByRole('option').first().waitFor(); await page.screenshot({ path: process.env.SHOT }); }
  console.log('session model: header picker, search, level follows model, refusal shown, saved chat has none');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
