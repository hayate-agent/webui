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
  const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));

  // A) Answer lost, the chat reports the chosen model: a read is not proof -> handed over as unverified, nothing sent,
  //    not re-applied; the operator's explicit send goes once into the same chat.
  calls.length = 0; modelMode = 'lost';
  await start(page); await chooseB(page); await submit(page, 'Hallo A');
  const alert = page.locator('.workspace-error');
  await alert.filter({ hasText: 'did not confirm that this choice was applied' }).waitFor({ timeout: 8000 });
  const chatA = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === 'Hallo A', null, { timeout: 8000 });
  assert.equal(count('create'), 1); assert.equal(count('model'), 1, 'the uncertain apply is not repeated'); assert.equal(count('send'), 0, 'a read back never auto-sends');
  assert.ok(calls.findIndex(c => c.action === 'models') > calls.findIndex(c => c.action === 'model'), 'outcome read back from the chat');
  const handedA = new Map(await pending(page)).get(`remote:null:akira:${chatA}`);
  assert.equal(handedA?.modelOutcome, 'unverified');
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  await until(() => count('send') === 1, 'explicit send after inspection (A)');
  await settled(page, 'Hallo A');
  assert.equal(calls.find(c => c.action === 'send').streamId, chatA); assert.equal(calls.find(c => c.action === 'send').id, handedA.id);
  assert.equal(count('create'), 1, 'no second chat'); assert.equal(count('model'), 1);

  // B) Answer lost and the chat still runs another model: nothing re-applied, nothing sent; the chat opens with the draft.
  calls.length = 0; modelMode = 'fail';
  await start(page); await chooseB(page); await submit(page, 'Hallo B');
  await alert.filter({ hasText: 'runs a/one · low, not the chosen b/two · low' }).waitFor({ timeout: 8000 });
  const chatB = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  await page.waitForFunction(() => document.querySelector('[data-model-picker]')?.textContent.includes('a/one'), null, { timeout: 8000 });
  assert.equal(await composer(page).inputValue(), 'Hallo B', 'the draft moved to the created chat');
  assert.equal(count('create'), 1); assert.equal(count('model'), 1, 'no automatic second apply'); assert.equal(count('send'), 0, 'nothing sent with an unverified model');
  const handed = new Map(await pending(page));
  assert.equal(handed.has('remote:undefined:akira:new'), false, 'no pending new-chat submission remains (no duplicate stream on retry)');
  const chatAttempt = handed.get(`remote:null:akira:${chatB}`);
  assert.equal(chatAttempt?.modelOutcome, 'differs'); assert.equal(chatAttempt?.modelChoice, undefined); assert.equal(chatAttempt?.text, 'Hallo B');
  // The operator inspects the header and sends explicitly: the same submission goes to the SAME chat.
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  await until(() => count('send') === 1, 'explicit send after inspection');
  await settled(page, 'Hallo B');
  const sendB = calls.find(c => c.action === 'send');
  assert.equal(sendB.streamId, chatB); assert.equal(sendB.id, chatAttempt.id, 'the same message identity, not a new one');
  assert.equal(count('create'), 1, 'no second chat'); assert.equal(count('model'), 1);

  // C) Answer lost and the chat cannot be read: unknown, handled like B (inspectable, actionable, never re-applied).
  calls.length = 0; modelMode = 'fail'; failModelsRead = true;
  await start(page); await chooseB(page); await submit(page, 'Hallo C');
  await alert.filter({ hasText: 'could not be confirmed' }).waitFor({ timeout: 8000 });
  failModelsRead = false;
  const chatC = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === 'Hallo C', null, { timeout: 8000 });
  assert.equal(count('model'), 1); assert.equal(count('send'), 0); assert.equal(count('create'), 1);
  const handedC = new Map(await pending(page));
  const attemptC = handedC.get(`remote:null:akira:${chatC}`);
  assert.equal(attemptC?.modelOutcome, 'unknown'); assert.equal(attemptC?.text, 'Hallo C'); assert.equal(attemptC?.modelChoice, undefined, 'the uncertain choice is not carried on (no later re-apply)');
  assert.equal([...handedC.keys()].some(key => key.startsWith('remote:undefined:akira:')), false, 'no pending new-chat submission remains (no second create)');
  // Actionable: the operator's explicit send goes once into the SAME chat with the SAME message identity.
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  await until(() => count('send') === 1, 'explicit send after unknown (C)');
  await settled(page, 'Hallo C');
  assert.equal(calls.find(c => c.action === 'send').streamId, chatC); assert.equal(calls.find(c => c.action === 'send').id, attemptC.id, 'same message identity');
  assert.equal(count('create'), 1, 'no second chat'); assert.equal(count('model'), 1, 'no model retry');

  // D) Refused: also handed over, the refusal is stated, nothing sent.
  calls.length = 0; modelMode = 'refuse';
  await start(page); await chooseB(page); await submit(page, 'Hallo D');
  await alert.filter({ hasText: 'refused the model choice b/two · low' }).waitFor({ timeout: 8000 });
  assert.equal(count('model'), 1); assert.equal(count('send'), 0); assert.equal(count('create'), 1);

  // E) Page reload while the apply is in flight (the persisted state says "applying"): the retry of the same submission
  //    reuses the same creation, only READS the model; the read is not proof, so the chat is handed over (no send).
  calls.length = 0; modelMode = 'hold';
  await start(page); await chooseB(page); await submit(page, 'Hallo E');
  await until(() => count('model') === 1, 'apply started');
  const applying = [...new Map(await pending(page)).values()].find(item => item.text === 'Hallo E');
  assert.equal(applying?.modelApplying, true, 'the in-flight apply is persisted as uncertain');
  await start(page);   // full reload: the browser loses the answer
  hold(); modelMode = 'fail';   // the agent finished the apply meanwhile; any second apply would be visible as a failure
  await page.getByText('b/two · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
  await submit(page, 'Hallo E');
  await alert.filter({ hasText: 'did not confirm that this choice was applied' }).waitFor({ timeout: 8000 });
  assert.equal(count('send'), 0, 'no automatic send after reload');
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === 'Hallo E', null, { timeout: 8000 });
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  await until(() => count('send') === 1, 'explicit send after reload');
  await settled(page, 'Hallo E');
  const createsE = calls.filter(c => c.action === 'create');
  assert.equal(createsE.length, 2); assert.equal(createsE[1].idempotencyKey, createsE[0].idempotencyKey, 'same creation after reload');
  assert.equal(count('model'), 1, 'no second apply after reload'); assert.equal(byKey.size, 5, 'one chat per submission');
  assert.equal(calls.find(c => c.action === 'send').streamId, byKey.get(createsE[0].idempotencyKey));

  // F) Accepted-only answer, the read shows the choice: still not proof -> handed over as unverified, nothing sent.
  calls.length = 0; modelMode = 'accepted';
  await start(page); await chooseB(page); await submit(page, 'Hallo F');
  await alert.filter({ hasText: 'did not confirm that this choice was applied' }).waitFor({ timeout: 8000 });
  const chatF = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  assert.equal(count('create'), 1); assert.equal(count('model'), 1); assert.equal(count('send'), 0, 'accepted-only never auto-sends');
  const at = action => calls.findIndex(c => c.action === action);
  assert.ok(at('model') < at('models'), 'accepted-only is read back once');
  assert.equal(new Map(await pending(page)).get(`remote:null:akira:${chatF}`)?.modelOutcome, 'unverified');

  // I) Accepted, NOT applied, and the read echoes the request (released Hayate workspace): never sent automatically.
  calls.length = 0; modelMode = 'echo';
  await start(page); await chooseB(page); await submit(page, 'Hallo I');
  await alert.filter({ hasText: 'did not confirm that this choice was applied' }).waitFor({ timeout: 8000 });
  const chatI = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  assert.equal(streams.get(chatI).model, 'a/one', 'the fake chat really kept its old model');
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === 'Hallo I', null, { timeout: 8000 });
  assert.equal(count('create'), 1); assert.equal(count('model'), 1, 'not re-applied'); assert.equal(count('send'), 0, 'nothing sent to a chat on the wrong model');
  assert.equal(new Map(await pending(page)).get(`remote:null:akira:${chatI}`)?.modelOutcome, 'unverified');

  // J) The apply answer itself reports the full chosen state (PI adapter, `get_state` after the change): sent once.
  calls.length = 0; modelMode = 'ok';
  await start(page); await chooseB(page); await submit(page, 'Hallo J');
  await until(() => count('send') === 1, 'send after a reported state');
  await settled(page, 'Hallo J');
  assert.equal(count('create'), 1); assert.equal(count('model'), 1); assert.equal(count('models'), 0, 'a reported state needs no read');
  assert.ok(at('model') < at('send'), 'the choice is applied before the first message');

  // G) Partial application, accepted-only: effort set, model not. The read shows the difference: handed over, nothing sent.
  calls.length = 0; modelMode = 'partial';
  await start(page); await chooseB(page); await submit(page, 'Hallo G');
  await alert.filter({ hasText: 'runs a/one · low, not the chosen b/two · low' }).waitFor({ timeout: 8000 });
  const chatG = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  assert.equal(count('model'), 1); assert.equal(count('send'), 0); assert.equal(count('create'), 1);
  assert.equal(new Map(await pending(page)).get(`remote:null:akira:${chatG}`)?.modelOutcome, 'differs');

  // H) Accepted-only and the read fails: unknown, never treated as confirmed.
  calls.length = 0; modelMode = 'accepted'; failModelsRead = true;
  await start(page); await chooseB(page); await submit(page, 'Hallo H');
  await alert.filter({ hasText: 'could not be confirmed' }).waitFor({ timeout: 8000 });
  failModelsRead = false;
  const chatH = byKey.get(calls.find(c => c.action === 'create').idempotencyKey);
  assert.equal(count('model'), 1); assert.equal(count('send'), 0); assert.equal(count('create'), 1);
  assert.equal(new Map(await pending(page)).get(`remote:null:akira:${chatH}`)?.modelOutcome, 'unknown');
  assert.equal(byKey.size, 10, 'one chat per submission');

  assert.deepEqual(errors, []);
  console.log('new-chat model outcome browser test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
