// Paired durable chat contract: real browser -> WebUI gateway -> dashboard API
// chat outbox -> AgentHub -> Agent Link WSS -> outbound agent Workspace.
// Run: HAYATE_PLUGINS_ROOT=<plugins checkout> node test/durable-chat.integration.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { createDashboard } from '../server/server.mjs';
if (!process.env.HAYATE_PLUGINS_ROOT) throw Error('Set HAYATE_PLUGINS_ROOT to the Plugins checkout with the chat outbox');
const load = file => import(pathToFileURL(path.join(process.env.HAYATE_PLUGINS_ROOT, file)));
// WebUI-only CI may run against a Plugins main that predates the backend chat outbox.
if (!existsSync(path.join(process.env.HAYATE_PLUGINS_ROOT, 'dashboard-api/chat-outbox.mjs'))) {
  if (process.env.HAYATE_REQUIRE_CHAT_OUTBOX === '1') throw Error('Plugins checkout has no backend chat outbox');
  console.log('SKIP durable chat integration: Plugins checkout has no dashboard-api/chat-outbox.mjs'); process.exit(0);
}
const { setup } = await load('agent-link/test/fixture.mjs');
const { AgentRelay } = await load('agent-link/websocket-relay.mjs');
const { OutboundAgentLink } = await load('agent-link/websocket-client.mjs');
const { WebUIChannel } = await load('dashboard-api/index.mjs');
const { Workspace } = await load('workspace/service.mjs');
const { Identity, passwordRecord } = await load('identity/service.mjs');
const { CAPABILITIES } = await load('agent-link/workspace-protocol.mjs');
const UNSUPPORTED = 'This agent does not support durable chat delivery; send the message live';
const CONFLICT = 'Message id already used for different content';
const cleanup = []; let dashboard, api, client, relay, browser;
async function port() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
async function wait(fn, label = 'condition', timeout = 15_000) { const until = Date.now() + timeout; while (!(await fn())) { if (Date.now() > until) throw Error(`Durable chat integration deadline: ${label}`); await new Promise(r => setTimeout(r, 25)); } }
const step = name => console.log(`ok - ${name}`);
try {
  const f = await setup({ after: action => cleanup.push(action) }); await f.server.stop();
  const origin = `https://127.0.0.1:${await port()}`, backendPort = await port();
  relay = new AgentRelay({ home: f.centralHome, origin }); await relay.open({ listen: false });
  f.central.registerAdapter('hayate-wss', relay.adapter);
  const own = new Workspace({ home: f.centralHome, cwd: f.centralHome, agent: 'Own Hayate', executionContexts: { async bind() {} } });
  await own.open(); await own.channel.start(async () => {}); cleanup.push(() => own.stop());
  const identity = new Identity({ username: 'admin', password: await passwordRecord('fixture-password-long') }); cleanup.push(() => identity.stop());
  const entries = { identity, workspaces: own, 'agent-hub': f.central, 'agent-link-relay': relay };
  api = new WebUIChannel({ home: f.centralHome, port: backendPort, network: { host: '127.0.0.1', origin, keyFile: f.config.keyFile, certFile: f.config.certFile }, services: { get: name => entries[name] ? { version: 1, implementation: entries[name] } : undefined } });
  await api.start(async () => {});
  const tls = { key: await readFile(f.config.keyFile), cert: await readFile(f.config.certFile) };
  dashboard = await createDashboard({ origin, upstream: `https://127.0.0.1:${backendPort}`, upstreamOrigin: origin, upstreamServername: 'localhost', ca: tls.cert, tls, workItems: false });
  const makeClient = (workspace = f.workspace) => new OutboundAgentLink({ home: f.targetHome, agent: 'Remote Hayate', workspace, credentials: f.targetVault,
    config: { projects: { 'central-project': f.project.id }, shareStandalone: true, capabilities: CAPABILITIES, relays: [{ origin, caFile: f.config.certFile }] }, reconnectMinMs: 50, reconnectMaxMs: 100 });
  client = makeClient(); await client.open();
  const invitation = await relay.invite('operator', { name: 'Remote Hayate' }); await client.enroll(origin, invitation.code);
  await wait(() => client.status().connected && relay.list('operator').find(a => a.id === client.status().id)?.connected, 'enrolled agent connected');
  await relay.accept('operator', client.status().id, f.central);
  const agentId = f.central.list('operator')[0].id;
  const stream = await f.central.request('operator', agentId, 'streams', { action: 'create', projectId: f.project.id, title: 'Durable chat', idempotencyKey: crypto.randomUUID() });
  const stored = id => f.workspace.stream('operator', stream.id).messages.filter(message => message.id === id);
  const storedText = text => f.workspace.stream('operator', stream.id).messages.filter(message => message.text === text);
  const connectedLive = () => relay.list('operator')[0]?.connected === true;

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  const errors = [], requests = [], frames = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', item => { const url = new URL(item.url()); requests.push({ origin: url.origin, method: item.method(), path: url.pathname, body: item.postData() ? (() => { try { return JSON.parse(item.postData()); } catch { return undefined; } })() : undefined }); });
  page.on('websocket', ws => ws.on('framesent', frame => { try { frames.push(JSON.parse(frame.payload)); } catch { /* binary */ } }));
  const api2 = (method, route, data) => page.request.fetch(origin + '/api/workspace' + route, { method, ...(data ? { data } : {}), headers: { origin, 'x-hayate-webui': '1' } });
  const outboxPosts = () => requests.filter(r => r.method === 'POST' && r.path === '/api/workspace/chat-outbox');
  const liveSends = () => requests.filter(r => r.method === 'POST' && r.path === `/api/workspace/agents/${agentId}/request` && r.body?.input?.action === 'send');
  await page.goto(origin);
  await page.getByLabel('Username', { exact: true }).fill('admin'); await page.getByLabel('Password', { exact: true }).fill('fixture-password-long');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator(`.workspace-agent-group[data-agent-id="${agentId}"]`).waitFor();

  // 1. Capability and roster contract over REST.
  const capabilitiesResponse = await api2('GET', '/capabilities'); const capabilities = await capabilitiesResponse.json();
  assert.equal(capabilities['chat-outbox-v1'], 1, 'backend advertises chat-outbox-v1');
  const online = (await (await api2('GET', '/agents')).json()).agents.find(a => a.id === agentId);
  assert.equal(online.connected, true); assert.ok(online.features.includes('durable-chat-v1'), JSON.stringify(online.features));
  step('capability chat-outbox-v1 and roster durable-chat-v1 over REST');

  await page.goto(`${origin}/#/chat/${encodeURIComponent(agentId)}/${encodeURIComponent(stream.id)}`);
  const draft = page.getByLabel('Next project step');
  const mode = page.getByRole('combobox', { name: 'PI delivery mode', exact: true });
  await mode.waitFor();
  const followUp = async () => { await mode.click(); await page.getByRole('option', { name: 'Follow up', exact: true }).click(); };
  const sendButton = page.getByRole('button', { name: 'Send ↑', exact: true });
  const receipt = text => page.locator('article.user').filter({ hasText: text });
  const accepted = async text => {
    await receipt(text).locator('[data-message-status="accepted"]').waitFor();
    assert.equal(await receipt(text).count(), 1, 'no duplicate pending and history bubbles');
    assert.equal(await page.locator('.workspace-chat-outbox-status:visible').count(), 0);
  };

  // 2. Online durable send: REST POST, stable id, agent admits once, WSS chat-status.
  await followUp(); await draft.fill('Durable online');
  let response = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
  await sendButton.click(); assert.equal((await response).status(), 202);
  await page.waitForFunction(() => !document.querySelector('[aria-label="Next project step"]').value);
  const onlinePost = outboxPosts().at(-1).body;
  assert.equal(onlinePost.agentId, agentId); assert.equal(onlinePost.streamId, stream.id); assert.match(onlinePost.id, /^[0-9a-f-]{36}$/);
  await wait(() => stored(onlinePost.id).length === 1, 'online message admitted');
  await accepted('Durable online');
  assert.equal((await (await api2('GET', '/chat-outbox/' + onlinePost.id)).json()).state, 'delivered');
  assert.equal(liveSends().length, 0, 'durable agent: no live send');
  step('online: POST /chat-outbox 202 -> delivered once, chat-status rendered, no live path');

  // 3. Unknown outcome: the 202 is lost after the backend accepted. No live fallback; same draft keeps its id.
  let loseNext = true;
  await page.route('**/api/workspace/chat-outbox', async route => {
    if (route.request().method() !== 'POST' || !loseNext) return route.continue();
    loseNext = false; const real = await route.fetch(); assert.equal(real.status(), 202); await route.abort('failed');
  });
  await followUp(); await draft.fill('Lost receipt');
  const before = outboxPosts().length;
  await sendButton.click();
  await wait(() => outboxPosts().length === before + 1 && !loseNext, 'lost outbox post');
  await page.waitForTimeout(200);
  assert.equal(await draft.inputValue(), 'Lost receipt', 'uncertain acceptance keeps the draft');
  assert.equal(liveSends().length, 0, 'unknown outcome never falls back to live');
  response = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
  await sendButton.click(); const duplicate = await response;
  assert.equal(duplicate.status(), 202); assert.equal((await duplicate.json()).duplicate, true, 'resend is the same backend entry');
  const [lostPost, resendPost] = outboxPosts().slice(-2).map(r => r.body);
  assert.equal(resendPost.id, lostPost.id, 'same draft keeps its message id');
  await page.waitForFunction(() => !document.querySelector('[aria-label="Next project step"]').value);
  await wait(() => stored(lostPost.id).length === 1, 'lost-receipt message admitted');
  await page.waitForTimeout(300); assert.equal(storedText('Lost receipt').length, 1, 'admitted exactly once');
  assert.equal(liveSends().length, 0);
  await page.unroute('**/api/workspace/chat-outbox');
  step('unknown: lost 202 -> no live fallback, same-id resend is duplicate, admitted once');

  // 4. Conflict: the id already names different content. No live fallback, draft kept.
  const fixedId = crypto.randomUUID();
  assert.equal((await api2('POST', '/chat-outbox', { id: fixedId, agentId, streamId: stream.id, text: 'Original content', mode: 'followUp' })).status(), 202);
  await wait(() => stored(fixedId).length === 1, 'original content admitted');
  await page.evaluate(id => { window.__randomUUID = crypto.randomUUID.bind(crypto); crypto.randomUUID = () => id; }, fixedId);
  await followUp(); await draft.fill('Different content');
  response = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
  await sendButton.click(); const conflict = await response;
  assert.equal(conflict.status(), 409);
  const conflictBody = await conflict.json(); assert.equal(conflictBody.error, CONFLICT); assert.equal(conflictBody.code, undefined, 'conflict is not the unsupported refusal');
  await page.waitForTimeout(200);
  assert.equal(await draft.inputValue(), 'Different content', 'conflict keeps the draft');
  assert.equal(liveSends().length, 0, 'conflict never falls back to live');
  assert.equal(storedText('Different content').length, 0);
  await page.evaluate(() => { crypto.randomUUID = window.__randomUUID; });
  await draft.fill('');
  step('conflict: 409 different content -> no live fallback, draft kept, nothing admitted');

  // 5. Offline agent: roster changes over WSS, no agent interrogation, durable queue, delivery after reconnect.
  await client.stop(); await wait(() => !connectedLive(), 'agent offline');
  await page.locator(`.workspace-agent-group[data-agent-id="${agentId}"] .workspace-agent-connection`, { hasText: 'Offline' }).waitFor();
  const roster = (await (await api2('GET', '/agents')).json()).agents.find(a => a.id === agentId);
  assert.equal(roster.connected, false); assert.ok(roster.features.includes('durable-chat-v1'));
  const queueButton = page.getByRole('button', { name: 'Queue message', exact: true });
  await queueButton.waitFor();
  await draft.fill('While offline');
  response = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/workspace/chat-outbox'));
  await queueButton.click(); const queued = await response;
  assert.equal(queued.status(), 202);
  const queuedRow = (await queued.json()).message; assert.ok(['queued', 'sending'].includes(queuedRow.state), queuedRow.state);
  await page.waitForFunction(() => !document.querySelector('[aria-label="Next project step"]').value);
  await receipt('While offline').locator('[data-message-status="follow-up-queued"]').waitFor();
  assert.equal(stored(queuedRow.id).length, 0, 'not delivered while offline');
  client = makeClient(); await client.open(); await wait(connectedLive, 'agent reconnected');
  await wait(() => stored(queuedRow.id).length === 1, 'queued message delivered after reconnect');
  await accepted('While offline');
  await page.getByRole('button', { name: 'Send ↑', exact: true }).waitFor();
  assert.equal(liveSends().length, 0);
  step('offline: WSS roster shows Offline, queued 202, delivered once after reconnect, chat-status rendered');

  // 6. Explicit unsupported: a build without durable dedup replaces the session; only then the live REST path with the same id.
  await client.stop(); await wait(() => !connectedLive(), 'durable build stopped');
  let probes = 0;
  const legacyWorkspace = new Proxy(f.workspace, { get(target, key) {
    const value = Reflect.get(target, key);
    if (key === 'submit' && ++probes === 1) return undefined; // connect-time probe: no durable-chat-v1
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  client = makeClient(legacyWorkspace); await client.open(); await wait(connectedLive, 'legacy build connected');
  await wait(async () => { const agent = (await (await api2('GET', '/agents')).json()).agents.find(a => a.id === agentId); return agent.connected && !agent.features.includes('durable-chat-v1'); }, 'roster without durable-chat-v1');
  await page.waitForTimeout(300); // roster frame -> UI re-reads the roster
  await followUp(); await draft.fill('Legacy live');
  const live = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith(`/api/workspace/agents/${agentId}/request`));
  await sendButton.click(); assert.equal((await live).status(), 200);
  const refused = outboxPosts().at(-1);
  assert.equal(refused.body.text, 'Legacy live', 'outbox was asked first');
  assert.equal(liveSends().length, 1, 'exactly one live send');
  assert.equal(liveSends()[0].body.input.id, refused.body.id, 'live fallback keeps the message id');
  await wait(() => stored(refused.body.id).length === 1, 'legacy live message admitted');
  const unsupported = await api2('POST', '/chat-outbox', { id: crypto.randomUUID(), agentId, streamId: stream.id, text: 'probe', mode: 'followUp' });
  assert.equal(unsupported.status(), 409);
  const refusal = await unsupported.json();
  if (refusal.code !== undefined) assert.deepEqual({ code: refusal.code, queued: refusal.queued }, { code: 'DURABLE_CHAT_UNSUPPORTED', queued: false });
  else assert.equal(refusal.error, UNSUPPORTED);
  console.log(`  unsupported refusal: ${refusal.code ? `code=${refusal.code} queued=${refusal.queued}` : 'legacy message'}`);
  step('unsupported: explicit 409 -> single live REST send via backend with the same id');

  // Browser boundary: only the WebUI origin, chat never over WSS.
  assert.deepEqual([...new Set(requests.map(r => r.origin))], [origin], 'browser talks only to the WebUI origin');
  assert.equal(requests.some(r => r.path.startsWith('/api/agent-link/')), false, 'browser never uses the agent link');
  assert.equal(frames.some(frame => frame.input?.action === 'send' || frame.type === 'send'), false, 'no chat send over WebSocket');
  assert.deepEqual(errors, []);
  step('boundary: browser used only WebUI REST/WSS; no chat over WSS; no direct agent access');
  console.log('Paired durable chat contract passed.');
} finally {
  await browser?.close(); await client?.stop(); await dashboard?.stop(); await api?.stop(); await relay?.stop();
  for (const action of cleanup.reverse()) await action();
}
