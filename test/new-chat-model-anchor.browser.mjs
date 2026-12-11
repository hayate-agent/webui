import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// The model/effort chosen for a NEW chat is applied to the created chat before its first message. When that apply has an
// unknown outcome, the chat's own state decides. Only the apply's own answer with the full state confirms (message sent);
// a read back can reveal a difference but never confirms (an agent may echo the request there). Differing/refused/
// unknown/unverified -> nothing is re-applied, nothing is sent, no second chat is created, and the chat opens with the
// draft so the operator can inspect it and send explicitly into that same chat.
const FEATURES = ['idempotent-stream-create', 'standalone-chats', 'session-model-v1', 'new-chat-model-v1'];
const MODELS = [{ ref: 'a/one', reasoning: ['low', 'high'] }, { ref: 'b/two', reasoning: ['low', 'high'] }];
const calls = [], streams = new Map(), byKey = new Map();
let modelMode = 'ok', failModelsRead = false, hold;
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  const fail = () => { res.writeHead(502); res.end('{"error":"transient"}'); };
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: FEATURES }] });
  if (req.url === '/api/workspace/agents/akira/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw); calls.push({ capability, ...input });
    if (capability === 'projects') return out({ projects: [], features: FEATURES });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams' && input.action === 'new-chat-models') return out({ models: MODELS, current: { model: 'a/one', thinking: 'low' } });
    if (capability === 'streams' && input.action === 'create') {
      // Idempotent like the real agents: one creation key is one chat.
      if (!byKey.has(input.idempotencyKey)) { const id = `r${byKey.size + 1}`; byKey.set(input.idempotencyKey, id); streams.set(id, { model: 'a/one', thinking: 'low', title: input.title }); }
      const id = byKey.get(input.idempotencyKey); return out({ id, title: streams.get(id).title, projectId: null });
    }
    if (capability === 'streams') return out({ streams: [...streams].map(([id, s]) => ({ id, title: s.title, projectId: null })), features: FEATURES });
    const stream = streams.get(input.streamId);
    if (input.action === 'models') { if (failModelsRead) return fail(); return out({ models: MODELS, current: stream.reported ?? { model: stream.model, thinking: stream.thinking } }); }
    if (input.action === 'model') {
      const apply = () => { if (input.model) stream.model = input.model; if (input.thinking) stream.thinking = input.thinking; };
      if (modelMode === 'hold') { await new Promise(resolve => { hold = resolve; }); apply(); return out({ current: { model: stream.model, thinking: stream.thinking } }); }
      if (modelMode === 'lost') { apply(); return fail(); }   // applied, but the answer is lost
      if (modelMode === 'fail') return fail();                // not applied, answer lost
      if (modelMode === 'refuse') return out({ refused: 'unknown-model' });
      // Hayate agents (plugins/workspace chooseModel) answer accepted-only; the `models` read reports the state.
      if (modelMode === 'accepted') { apply(); return out({ accepted: true }); }
      // Like the released Hayate workspace: `/model` is refused inside the session, yet the request is recorded and echoed by `models`.
      if (modelMode === 'echo') { stream.reported = { model: input.model ?? null, thinking: input.thinking ?? null }; return out({ accepted: true }); }
      if (modelMode === 'partial') { if (input.thinking) stream.thinking = input.thinking; return out({ accepted: true }); }   // model not applied
      apply(); return out({ current: { model: stream.model, thinking: stream.thinking } });
    }
    if (input.action === 'send') return out({ accepted: true });
    if (input.action === 'read') return out({ id: input.streamId, title: stream?.title ?? 'x', busy: false, usage: { model: stream?.model, thinkingLevel: stream?.thinking }, messages: [], before: null });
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
const count = action => calls.filter(c => c.action === action).length;
const until = async (check, label) => { for (let i = 0; i < 80; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 100)); } throw Error(`timed out: ${label}`); };
const pending = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]'));
const start = async page => {
  await page.goto(origin);
  await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
  await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
  await page.getByRole('option', { name: 'Akira Test', exact: true }).click();
};
const chooseB = async page => {
  await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: 'Choose model and effort', exact: true }).click();
  await page.getByRole('option', { name: /b\/two/ }).click();
  await page.keyboard.press('Escape');
  await page.getByText('b/two · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
};
const submit = async (page, text) => { await page.getByLabel('Next project step').fill(text); await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); };
// Settled for THIS text; handed-over chats of earlier scenarios keep their own pending (unsent) submissions on purpose.
const settled = (page, text) => page.waitForFunction(text => document.querySelector('.bui-composer textarea')?.value === '' && !JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]').some(([, item]) => item.text === text), text, { timeout: 8000 });
const composer = page => page.locator('.bui-composer textarea');
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  await start(page);
  await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: 'Choose model and effort', exact: true }).click();
  const pos = () => page.evaluate(() => { const r = document.querySelector('.model-picker')?.getBoundingClientRect(); const b = document.querySelector('button[aria-label="Choose model and effort"]').getBoundingClientRect(); return r ? [Math.round(r.left), Math.round(r.top), Math.round(b.left), Math.round(b.bottom)] : null; });
  const opened = await pos(); assert.ok(opened, 'picker opened');
  await page.waitForTimeout(7000);
  assert.deepEqual(await pos(), opened, 'picker stays at its anchor across default refreshes');
  await page.getByRole('option', { name: /b\/two/ }).click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('button[aria-label="Choose model and effort"]').textContent(), 'b/two · low', 'chosen model shown on the button');
  await page.getByRole('radio', { name: 'high' }).click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('button[aria-label="Choose model and effort"]').textContent(), 'b/two · high', 'chosen reasoning shown on the button');
  await page.keyboard.press('Escape'); await page.waitForTimeout(6000);
  assert.equal(await page.locator('button[aria-label="Choose model and effort"]').textContent(), 'b/two · high', 'choice survives later repaints');
  console.log('new chat model picker anchor ok');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
