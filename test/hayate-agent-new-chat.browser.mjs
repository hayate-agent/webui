import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Agents announce NEUTRAL features; the dashboard never learns which harness is below.
//  - Akira-like agent: working-directory-v1 + turn-control-v1 (a Hayate agent, no PI marker): folder choice, steer/follow-up, stop all work
//    through the neutral requests (`streams/directories`, `messages/stop`), never through /api/pi/*.
//  - Randy-like agent: an older Hayate agent that announces neither (and the old, wrong `pi-live-v1`): no dialog, no controls, nothing hangs.
const calls = [], choices = new Map(); let failCreates = 0, failSends = 0, failDefaults = 1, failDirectories = 1, releaseIdle; let idleResponse = { accepted: true };
let defaultModel = { model: 'a/one', thinking: 'low' };
let holdDefaults = false, releaseDefaults, defaultsStarted;
const defaultsWaiting = new Promise(resolve => { defaultsStarted = resolve; });
const NEW = ['idempotent-stream-create', 'standalone-chats', 'timeline-outline-v1', 'fork-streams', 'working-directory-v1', 'turn-control-v1', 'session-model-v1', 'new-chat-model-v1', 'async-chat-create-v1'];
const OLD = ['idempotent-stream-create', 'standalone-chats', 'timeline-outline-v1', 'fork-streams', 'pi-live-v1'];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: NEW },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: OLD },
  { id: 'solo', name: 'Solo Project', capabilities: ['projects', 'streams', 'messages', 'activity'], features: NEW }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy|solo)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1], features = agent === 'randy' ? OLD : NEW;
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'projects') return out({ projects: agent === 'solo' ? [{ id: 'p1', title: 'Only project' }] : [], features });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'directories') { if (failDirectories > 0) { failDirectories--; res.writeHead(502); return res.end('{"error":"transient"}'); } return out(input.path ? { directory: input.path, parent: '/work', entries: [{ name: 'sub', path: input.path + '/sub' }] } : { roots: ['/work'], defaultCwd: '/work/base' }); }
  if (capability === 'streams' && input.action === 'new-chat-models') {
   assert.equal(input.async, true);
   if (failDefaults > 0) { failDefaults--; res.writeHead(502); return res.end('{"error":"transient"}'); }
   if (holdDefaults) {
    holdDefaults = false; defaultsStarted(); await new Promise(resolve => { releaseDefaults = resolve; });
    return out({ status: 'starting', retryAfterMs: 250 });
   }
   return out({ status: 'ready', models: [{ ref: 'a/one', reasoning: ['low', 'high'] }, { ref: 'b/two', reasoning: ['low', 'high'] }], current: defaultModel });
  }
  // This scenario exercises a confirmed apply; accepted-only handover is covered by new-chat-model-outcome.browser.mjs.
  if (capability === 'messages' && input.action === 'model') { const current = { model: input.model ?? null, thinking: input.thinking ?? null }; choices.set(`${agent}:${input.streamId}`, current); return out({ accepted: true, current }); }
  if (capability === 'messages' && input.action === 'models') return out({ models: [], current: choices.get(`${agent}:${input.streamId}`) ?? { model: 'a/one', thinking: 'low' } });
  if (capability === 'streams' && input.action === 'create') { if (failCreates > 0) { failCreates--; res.writeHead(502); return res.end('{"error":"transient"}'); } return out({ id: 'r1', title: input.title, projectId: null }); }
  if (capability === 'streams') return out({ streams: calls.some(c => c.agent === agent && c.action === 'create') ? [{ id: 'r1', title: 'Hallo', projectId: null }] : [], features });
  if (input.action === 'submission-status') return out({ status: idleResponse.error ? 'unknown' : 'rejected' });
  if (input.action === 'send' && input.text === 'Queued by Hayate') return out({ accepted: true, deliveryStatus: 'idle-queued' });
  if (input.action === 'send' && input.text.startsWith('Pending idle')) { const response = idleResponse; await new Promise(resolve => { releaseIdle = resolve; }); if (response.error) { res.writeHead(502); return out(response); } return out(response); }
  if (input.action === 'send' && failSends > 0) { failSends--; return out({ refused: 'busy' }); }
  if (input.action === 'send' || input.action === 'stop') return out({ accepted: true, stopped: true });
  if (input.action === 'read') return out({ id: 'r1', title: 'Hallo', busy: true, messages: [{ id: 'm1', role: 'user', text: 'Hallo', at: 1 }] });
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
// A request observed by the fake backend is not yet a settled browser submission.
// Finish successful scenarios before clearing calls or arming the next failure.
const delivered = page => page.waitForFunction(() =>
 document.querySelector('.bui-composer textarea')?.value === '' &&
 JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]').length === 0,
 null, { timeout: 8000 });
const start = async (page, name) => {
 await page.goto(origin);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
 await page.getByRole('option', { name, exact: true }).click();
};
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));

 // 1) Hayate agent WITH the neutral features: folder dialog, optional; controls visible; stop goes through the neutral request.
 await start(page, 'Akira Test');
 await page.getByRole('button', { name: 'Retry loading model and effort', exact: true }).click();
 const model = page.getByRole('button', { name: 'Choose model and effort', exact: true });
 await model.waitFor(); await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 assert.equal(calls.some(c => c.action === 'create'), false, 'initial values do not create a chat');
 const defaultsReadCount = () => calls.filter(c => c.action === 'new-chat-models').length;
 const idleCount = defaultsReadCount();
 defaultModel = { model: 'b/two', thinking: 'high' };
 await page.waitForTimeout(5200); // crosses the former polling interval
 assert.equal(defaultsReadCount(), idleCount, 'inactive composer does not poll static defaults');
 await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
 await page.getByText('b/two · high', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
 defaultModel = { model: 'a/one', thinking: 'low' };
 await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
 // Revisit a folder without an explicit model selection: defaults must be fetched again.
 const chooseFolder = page.getByRole('button', { name: 'Choose working directory (optional)', exact: true });
 await chooseFolder.click();
 const refreshDialog = page.getByRole('dialog', { name: 'Choose working directory' });
 await refreshDialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await refreshDialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.waitForFunction(() => document.querySelector('[aria-label="Choose working directory (optional)"]')?.textContent.includes('/work/sub'));
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 await chooseFolder.click();
 await refreshDialog.getByRole('button', { name: '↑ Parent' }).click();
 await refreshDialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.waitForFunction(() => document.querySelector('[aria-label="Choose working directory (optional)"]')?.textContent.includes('/work'));
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 const previousSubRequests = calls.filter(c => c.action === 'new-chat-models' && c.cwd === '/work/sub').length;
 await chooseFolder.click();
 await refreshDialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await refreshDialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 assert.ok(calls.filter(c => c.action === 'new-chat-models' && c.cwd === '/work/sub').length > previousSubRequests, 'revisiting a folder refreshes its defaults');
 holdDefaults = true;
 await model.click();
 await defaultsWaiting;
 await page.getByRole('option', { name: /b\/two/ }).click();
 await page.getByRole('radio', { name: 'high' }).click();
 await page.keyboard.press('Escape');
 assert.equal(await model.textContent(), 'b/two · high');
 assert.ok(calls.filter(c => c.action === 'directories' && !c.path).length >= 2, 'transient directory failure is retried on a subsequent render');

 // Changing to a new folder or revisiting one must not reload the model picker after an explicit selection.
 const dialog = refreshDialog;
 const requestsAfterChoice = defaultsReadCount();
 const unexpectedPreviews = [];
 const trackPostChoicePreview = request => {
  if (new URL(request.url()).pathname !== '/api/workspace/agents/akira/request' || request.method() !== 'POST') return;
  const { input } = request.postDataJSON();
  if (input?.action === 'new-chat-models') unexpectedPreviews.push(input);
 };
 page.on('request', trackPostChoicePreview);
 const confirmFolder = async cwd => {
  await dialog.getByRole('button', { name: 'Use this folder' }).click();
  await chooseFolder.filter({ hasText: `📁 ${cwd}` }).waitFor();
  assert.equal(await model.textContent(), 'b/two · high', `explicit choice stays visible in ${cwd}`);
  assert.equal(await model.isEnabled(), true, `model picker stays usable in ${cwd}`);
 };
 try {
  await chooseFolder.click();
  await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
  await confirmFolder('/work/sub/sub');
 } finally { releaseDefaults(); } // The old folder's in-flight refresh must stop rather than poll again.
 await chooseFolder.click();
 await dialog.getByRole('button', { name: '/work/sub', exact: true }).click();
 await confirmFolder('/work/sub');
 await chooseFolder.click();
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await confirmFolder('/work/sub/sub');
 await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
 await model.click();
 assert.equal(await page.getByRole('option', { name: /b\/two/ }).getAttribute('aria-selected'), 'true');
 assert.equal(await page.getByRole('radio', { name: 'high' }).getAttribute('aria-checked'), 'true');
 await page.keyboard.press('Escape');
 await page.getByLabel('Next project step').fill('Hallo');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await delivered(page);
 page.off('request', trackPostChoicePreview);
 assert.deepEqual(unexpectedPreviews, [], 'changing folders, returning to the tab, and reopening the picker do not request previews after a choice');
 assert.equal(defaultsReadCount(), requestsAfterChoice);
 const created = calls.find(c => c.agent === 'akira' && c.action === 'create');
 assert.ok(created, 'the chat was created'); assert.equal(created.cwd, '/work/sub/sub', 'the chosen folder is sent');
 const modelCall = calls.find(c => c.agent === 'akira' && c.action === 'model');
 assert.equal(modelCall.model, 'b/two'); assert.equal(modelCall.thinking, 'high');
 assert.ok(calls.indexOf(created) < calls.indexOf(modelCall) && calls.indexOf(modelCall) < calls.findIndex(c => c.agent === 'akira' && c.action === 'send'), 'choice is applied before first message');
 assert.ok(calls.some(c => c.agent === 'akira' && c.capability === 'streams' && c.action === 'directories'), 'folders come from the neutral request');
 await page.getByRole('combobox', { name: 'PI delivery mode' }).waitFor({ state: 'visible', timeout: 8000 });   // steer / follow up offered once the chat is open
 await page.getByRole('button', { name: /^Stop/ }).click();
 await page.waitForFunction(() => true);
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'stop'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(calls.some(c => c.agent === 'akira' && c.capability === 'messages' && c.action === 'stop' && c.streamId === 'r1'), 'stop is the neutral request');
 await page.getByLabel('Next project step').fill('Noch was');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'send' && c.text === 'Noch was'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'send' && c.text === 'Noch was')?.mode, 'steer', 'the delivery mode is sent');
 await delivered(page);
 assert.ok(!calls.some(c => String(c.route ?? '').startsWith('/api/pi/')), 'nothing is requested from /api/pi/*');

 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Send when idle' }).click();
 await page.getByLabel('Next project step').fill('Queued by Hayate');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 const idleBadge = page.getByRole('article').filter({ hasText: 'Queued by Hayate' }).locator('[data-message-status="idle-queued"]');
 await idleBadge.waitFor();
 assert.equal(await idleBadge.textContent(), '⏳');
 await delivered(page);

 // A pending idle send must not prevent a later steer in the same conversation.
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Send when idle' }).click();
 await page.getByLabel('Next project step').fill('Pending idle');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 80 && !releaseIdle; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(releaseIdle, 'idle request reached the agent');
 try {
  await page.waitForFunction(() => !document.querySelector('.bui-composer button[type=submit]')?.disabled, null, { timeout: 3000 });
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  await page.getByText('This idle message is still awaiting a response; it was not resent.').last().waitFor({ timeout: 8000 });
  assert.equal(calls.filter(c => c.text === 'Pending idle').length, 1, 'in-flight duplicate is not replayed');
  await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
  await page.getByRole('option', { name: 'Steer current work' }).click();
  await page.getByLabel('Next project step').fill('Later steer');
  await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
  for (let i = 0; i < 40 && !calls.some(c => c.action === 'send' && c.text === 'Later steer'); i++) await new Promise(resolve => setTimeout(resolve, 100));
  const idle = calls.find(c => c.action === 'send' && c.text === 'Pending idle');
  const steer = calls.find(c => c.action === 'send' && c.text === 'Later steer');
  assert.equal(steer?.mode, 'steer'); assert.notEqual(steer?.id, idle.id);
  await page.getByLabel('Next project step').fill('Keep this draft');
 } finally { releaseIdle(); }
 await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]').length === 0, null, { timeout: 8000 });
 assert.equal(await page.getByLabel('Next project step').inputValue(), 'Keep this draft', 'late idle response must not erase a newer draft');
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Send when idle' }).click();
 await page.getByLabel('Next project step').fill('Pending idle refused');
 idleResponse = { refused: 'rejected' }; releaseIdle = undefined;
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 80 && !releaseIdle; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(releaseIdle);
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Follow up' }).click();
 await page.getByLabel('Next project step').fill('Later followup');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.action === 'send' && c.text === 'Later followup'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(calls.find(c => c.text === 'Later followup')?.mode, 'followUp');
 releaseIdle();
 await page.getByRole('img', { name: 'Zustellung abgelehnt – nicht gesendet' }).waitFor({ timeout: 8000 });
 await delivered(page);
 // A lost response keeps the exact idle identity for a later explicit retry, even after another send.
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Send when idle' }).click();
 await page.getByLabel('Next project step').fill('Pending idle unknown');
 idleResponse = { error: 'connection lost' }; releaseIdle = undefined;
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 80 && !releaseIdle; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(releaseIdle); const unknownId = calls.find(c => c.text === 'Pending idle unknown').id;
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Steer current work' }).click();
 await page.getByLabel('Next project step').fill('After unknown');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.text === 'After unknown'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(calls.some(c => c.text === 'After unknown'));
 // A backend call and the already-persisted idle attempt do not mean either
 // browser submission has settled. Wait for the steer before releasing idle,
 // then wait for the failure notice before interacting with the mode selector.
 await page.waitForFunction(() => document.querySelector('.bui-composer textarea')?.value === '', null, { timeout: 8000 });
 releaseIdle();
 await page.getByRole('alert').filter({ hasText: /connection lost|operation failed|acceptance unknown/i }).waitFor({ timeout: 8000 });
 await page.waitForFunction(id => JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]').some(([, a]) => a.id === id), unknownId);
 await page.getByRole('combobox', { name: 'PI delivery mode' }).click();
 await page.getByRole('option', { name: 'Send when idle' }).click();
 await page.getByLabel('Next project step').fill('Pending idle unknown');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.getByRole('alert').filter({ hasText: 'Delivery is still unconfirmed' }).waitFor();
 assert.equal(calls.filter(c => c.text === 'Pending idle unknown').length, 1);
 idleResponse = { accepted: true }; releaseIdle = undefined;
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 80 && !releaseIdle; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(releaseIdle); assert.deepEqual(calls.filter(c => c.text === 'Pending idle unknown').map(c => c.id), [unknownId, unknownId]);
 releaseIdle(); await delivered(page);

 // 2) A new draft in the same tab starts with native defaults; sending it opens no folder dialog and sends no cwd.
 calls.length = 0;
 await page.getByRole('button', { name: 'New chat with Akira Test', exact: true }).click();
 await model.filter({ hasText: /^a\/one · low$/ }).waitFor();
 await page.getByLabel('Next project step').fill('Hallo 2');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(await dialog.count(), 0, 'sending never asks for a folder');
 assert.ok(calls.some(c => c.agent === 'akira' && c.action === 'create'), 'the chat is created right away');
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'create')?.cwd, undefined, 'no choice: no cwd is sent');
 assert.ok(!calls.some(c => c.agent === 'akira' && c.action === 'model'), 'the previous draft’s explicit choice is not applied');
 assert.ok(!calls.some(c => c.agent === 'akira' && c.action === 'directories' && c.path), 'no directory contents are browsed without a choice');
 await delivered(page);

 // A saved start folder persists, applies without opening the picker on Send, and can be reset.
 calls.length = 0;
 await start(page, 'Akira Test');
 const folderButton = page.getByRole('button', { name: 'Choose working directory (optional)', exact: true });
 await folderButton.click();
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await dialog.getByText('Start folder for this agent', { exact: true }).click();
 await dialog.getByRole('button', { name: 'Save as start folder', exact: true }).click();
 await dialog.getByText('Start folder: /work/sub', { exact: true }).waitFor();
 await page.keyboard.press('Escape');
 await dialog.waitFor({ state: 'hidden' });
 await page.reload();
 await start(page, 'Akira Test');
 await folderButton.filter({ hasText: '/work/sub' }).waitFor();
 await page.getByLabel('Next project step').fill('Use saved start folder');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await delivered(page);
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'create')?.cwd, '/work/sub');
 await start(page, 'Akira Test');
 await folderButton.click();
 const recentSub = dialog.getByRole('button', { name: '/work/sub', exact: true });
 await recentSub.waitFor();
 failDirectories = 1;
 await recentSub.click();
 await dialog.getByRole('alert').waitFor();
 assert.equal(await dialog.getByRole('button', { name: 'Use this folder' }).isDisabled(), true);
 await dialog.getByRole('button', { name: 'Try again' }).click();
 await dialog.getByRole('button', { name: '↑ Parent' }).waitFor();
 await dialog.getByText('Start folder for this agent', { exact: true }).click();
 await dialog.getByRole('button', { name: 'Reset start folder', exact: true }).click();
 await page.keyboard.press('Escape');
 await folderButton.filter({ hasNotText: '/work/sub' }).waitFor();

 // 2a) Retry after a failed create with a DIFFERENT folder: the shown choice is sent, as a new submission
 //     (own creation key), never the earlier folder.
 calls.length = 0; failCreates = 1;
 await start(page, 'Akira Test');
 await page.getByLabel('Next project step').fill('Hallo Retry');
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 await page.waitForFunction(() => !document.querySelector('button[aria-label="Send ↑"], .ui-send')?.disabled, null, { timeout: 8000 }).catch(() => {});
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
 await dialog.getByRole('button', { name: '/work/sub', exact: true }).waitFor();
 await dialog.locator('.dir-picker-current').filter({ hasText: '/work/sub' }).first().waitFor();
 await dialog.getByRole('button', { name: '↑ Parent' }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && calls.filter(c => c.agent === 'akira' && c.action === 'create').length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
 const [failed, retried] = calls.filter(c => c.agent === 'akira' && c.action === 'create');
 assert.equal(failed?.cwd, '/work/sub'); assert.equal(retried?.cwd, '/work', 'the retry sends the folder now shown');
 assert.notEqual(retried?.idempotencyKey, failed?.idempotencyKey, 'a different folder is a new submission, not a replay');
 await delivered(page);

 // 2a') Chat created, first message failed: the unchanged retry stays the SAME submission — same creation
 //      key and folder, so the already created chat is reused, never a second one in another folder.
 calls.length = 0; failSends = 1;
 await start(page, 'Akira Test');
 await page.getByLabel('Next project step').fill('Hallo Zweitversuch');
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'send'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 await new Promise(resolve => setTimeout(resolve, 300));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && calls.filter(c => c.agent === 'akira' && c.action === 'send').length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
 const creates = calls.filter(c => c.agent === 'akira' && c.action === 'create');
 assert.equal(creates.length, 1, 'a refused prompt never starts a second chat');
 assert.ok(creates.every(c => c.cwd === '/work/sub' && c.idempotencyKey === creates[0].idempotencyKey), 'every create of this submission is the same idempotent creation in the chosen folder');
 const sends = calls.filter(c => c.agent === 'akira' && c.action === 'send');
 assert.equal(sends.length, 2); assert.equal(sends[1].id, sends[0].id, 'the retry is the same message, not a new one');
 await delivered(page);

 // 2a'') Reload while the create is unconfirmed: the pending submission's folder is shown again and an unchanged
 //       retry is the same submission (same creation key, same folder) — no duplicate chat.
 calls.length = 0; failCreates = 1;
 await start(page, 'Akira Test');
 await page.getByLabel('Next project step').fill('Hallo Reload');
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor();
 await page.getByRole('button', { name: 'Choose model and effort', exact: true }).click();
 await page.getByRole('option', { name: /b\/two/ }).click();
 await page.keyboard.press('Escape');
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 await new Promise(resolve => setTimeout(resolve, 300));
 await start(page, 'Akira Test');   // full page load: in-memory choice is gone, sessionStorage keeps the attempt
 await page.waitForFunction(() => document.querySelector('.ui-folder-choice')?.textContent === '📁 /work/sub', null, { timeout: 8000 });
 await page.getByText('b/two · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
 await page.getByLabel('Next project step').fill('Hallo Reload');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && calls.filter(c => c.agent === 'akira' && c.action === 'create').length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
 const reloadCreates = calls.filter(c => c.agent === 'akira' && c.action === 'create');
 assert.equal(reloadCreates.length, 2); assert.equal(reloadCreates[1].idempotencyKey, reloadCreates[0].idempotencyKey, 'same creation after reload');
 assert.equal(reloadCreates[1].cwd, '/work/sub');
 await delivered(page);
 const reloadModel = calls.findIndex(c => c.agent === 'akira' && c.action === 'model' && c.model === 'b/two');
 const reloadSend = calls.findIndex(c => c.agent === 'akira' && c.action === 'send');
 assert.ok(reloadModel >= 0 && reloadSend > reloadModel, 'restored model applied before retry message');

 // 2b) An agent with exactly one shared project: a new chat goes to that project, so no folder choice is offered
 //     (a chosen folder would otherwise be shown but silently ignored).
 calls.length = 0;
 await start(page, 'Solo Project');
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'solo' && c.capability === 'projects'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 await page.waitForFunction(() => document.querySelector('.ui-folder-choice')?.hidden === true, null, { timeout: 8000 });
 const projectModel = page.getByRole('button', { name: 'Choose model and effort', exact: true });
 await page.getByText('a/one · low', { exact: true }).and(page.locator(':not(#app-tooltip)')).waitFor({ timeout: 8000 });
 assert.ok(calls.some(c => c.agent === 'solo' && c.action === 'new-chat-models' && c.projectId === 'p1'));
 assert.equal(calls.some(c => c.agent === 'solo' && c.action === 'create'), false);
 await projectModel.click();
 await page.getByRole('option', { name: /b\/two/ }).click();
 await page.keyboard.press('Escape');
 await page.getByLabel('Next project step').fill('Hallo Solo');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'solo' && c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 const soloCreate = calls.find(c => c.agent === 'solo' && c.action === 'create');
 assert.equal(soloCreate?.projectId, 'p1', 'the only project is the destination'); assert.equal(soloCreate?.cwd, undefined);
 await delivered(page);
 const projectActions = calls.filter(c => c.agent === 'solo');
 const modelIndex = projectActions.findIndex(c => c.action === 'model' && c.model === 'b/two');
 const sendIndex = projectActions.findIndex(c => c.action === 'send');
 assert.ok(modelIndex >= 0 && sendIndex > modelIndex, 'project model is applied before the first message');
 assert.equal(projectActions.filter(c => c.action === 'model').length, 1, 'the model is applied once');

 // 3) An older Hayate agent (announces `pi-live-v1` by mistake, no neutral features): nothing is asked, nothing hangs, no controls.
 calls.length = 0;
 await start(page, 'Randy Waterhouse');
 assert.ok(await page.getByRole('combobox', { name: 'PI delivery mode' }).isHidden().catch(() => true), 'no delivery mode without the feature');
 await page.getByLabel('Next project step').fill('Hallo Randy');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.getByText('Hallo Randy').first().waitFor({ timeout: 8000 });
 assert.equal(await dialog.count(), 0, 'an agent without the feature is not asked for a folder');
 assert.equal(calls.find(c => c.agent === 'randy' && c.action === 'create')?.cwd, undefined);
 assert.ok(calls.some(c => c.agent === 'randy' && c.action === 'send' && c.mode === undefined), 'no delivery mode is sent');
 assert.ok(!calls.some(c => String(c.route ?? '').startsWith('/api/pi/')), 'nothing is requested from /api/pi/*');
 assert.deepEqual(errors, []);
 console.log('Neutral agent protocol: folders, steer/follow-up and stop work for Hayate agents; older agents are left alone.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
