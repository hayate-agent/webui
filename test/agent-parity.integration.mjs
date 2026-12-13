// Real WebUI -> dashboard API -> own Workspace and outbound WSS Workspace.
// This complements the mandatory isolated browser matrix with real owner routing.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createDashboard } from '../server/server.mjs';
import { createWorkItemsService } from '../server/work-items/service.mjs';
import { memoryStorage } from '../server/work-items/storage.mjs';
if (!process.env.HAYATE_PLUGINS_ROOT) throw Error('Set HAYATE_PLUGINS_ROOT to the Plugins checkout with local-agent-protocol-v1');
const load = file => import(pathToFileURL(path.join(process.env.HAYATE_PLUGINS_ROOT, file)));
const { setup } = await load('agent-link/test/fixture.mjs');
const { AgentRelay } = await load('agent-link/websocket-relay.mjs');
const { OutboundAgentLink } = await load('agent-link/websocket-client.mjs');
const { WebUIChannel } = await load('dashboard-api/index.mjs');
const { Workspace } = await load('workspace/service.mjs');
const { Identity, passwordRecord } = await load('identity/service.mjs');
const { CAPABILITIES } = await load('agent-link/workspace-protocol.mjs');
const cleanup = []; let dashboard, api, client, relay, browser;
async function port() { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
async function wait(fn) { const until = Date.now() + 5000; while (!fn()) { if (Date.now() > until) throw Error('Agent parity integration deadline'); await new Promise(r => setTimeout(r, 20)); } }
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
  // WebUI-only CI may run with a pinned Plugins baseline predating native enrollment.
  const native = await load('work-items/link-enrollment.mjs').catch(error => { if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/work-items/link-enrollment.mjs')) throw error; });
  const service = native && createWorkItemsService({ storage: memoryStorage(), instanceId: 'native-enrollment-fixture' });
  const items = native && new (await load('work-items/contract.mjs')).WorkItems();
  const enrollment = native && await native.centralLinkEnrollment({ home: f.targetHome, items, credentials: f.targetVault });
  if (enrollment) cleanup.push(() => enrollment.stop());
  dashboard = await createDashboard({ origin, upstream: `https://127.0.0.1:${backendPort}`, upstreamOrigin: origin, upstreamServername: 'localhost', ca: tls.cert, tls, workItems: service ? { service } : false });
  client = new OutboundAgentLink({ home: f.targetHome, agent: 'Remote Hayate', workspace: f.workspace, credentials: f.targetVault, connectWorkItems: () => enrollment?.connect, config: { projects: {}, shareStandalone: true, capabilities: CAPABILITIES, relays: [{ origin, caFile: f.config.certFile }] } });
  await client.open();
  const invitation = await relay.invite('operator', { name: 'Remote Hayate' }); await client.enroll(origin, invitation.code);
  await wait(() => client.status().connected && relay.list('operator').find(a => a.id === client.status().id)?.connected);
  await relay.accept('operator', client.status().id, f.central);
  const remoteId = f.central.list('operator')[0].id;
  const chats = [];
  for (const [id, workspace] of [['local', own], [remoteId, f.workspace]]) {
    // Dynamic shared projects must stream too, not only statically mapped projects.
    const project = id === 'local' ? undefined : await f.central.request('operator', id, 'projects', { action: 'create', title: 'Dynamic project', cwd: f.targetHome, idempotencyKey: crypto.randomUUID() });
    const chat = await workspace.createStream('operator', { title: `Archived ${id}`, ...(project ? { projectId: project.id } : {}) });
    await workspace.submit('operator', chat.id, { id: crypto.randomUUID(), text: `History ${id}` });
    await workspace.update('operator', 'stream', chat.id, { archived: true }); chats.push({ id, workspace, chat });
  }
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.getByLabel('Username', { exact: true }).fill('admin'); await page.getByLabel('Password', { exact: true }).fill('fixture-password-long');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  for (const { id, workspace, chat } of chats) {
    const group = page.locator(`.workspace-agent-group[data-agent-id="${id}"]`);
    await group.getByRole('button', { name: /for agent/ }).click();
    await page.getByRole('menuitem', { name: 'Archived / removed chats…', exact: true }).click();
    await page.getByRole('dialog', { name: 'Archived / removed chats', exact: true }).getByRole('button', { name: `Restore Archived ${id} (archived)`, exact: true }).click();
    await page.waitForURL(url => url.hash === `#/chat/${id}/${chat.id}`);
    await page.locator('.ui-chat-message').getByText(`History ${id}`, { exact: true }).waitFor();
    assert.equal(workspace.stream('operator', chat.id).archived, false);
    // Owner events update the common renderer without a browser reload.
    await workspace.channel.send({ target: chat.id }, `Live ${id}`);
    await page.locator('.ui-chat-message').getByText(`Live ${id}`, { exact: true }).waitFor();
  }
  if (native) {
    const roster = await page.request.get(origin + '/api/work-items/v1/status');
    assert.equal(roster.status(), 200);
    assert.equal((await roster.json()).agents.find(a => a.id === remoteId)?.push, true);
    const auto = await page.request.post(origin + `/api/work-items/v1/agents/${remoteId}/connect`, { data: {}, headers: { origin, 'x-hayate-webui': '1' } });
    assert.deepEqual(await auto.json(), { connected: true, connection: service.connection });
    const projects = await items.run('list_projects', { connection: service.connection });
    assert.ok(Array.isArray(projects.projects), JSON.stringify(projects));
    const status = await page.request.get(origin + '/api/work-items/v1/status');
    assert.equal((await status.json()).agents.find(a => a.id === remoteId)?.connected, true);
    console.log('Native Work Items: authenticated WebUI -> paired WSS -> one-time redemption -> native MCP request.');
  }
  assert.deepEqual(errors, []);
  console.log('Real own HTTP + remote WSS parity: archived chats restore/open, owner state and live replies render on both.');
} finally {
  await browser?.close(); await client?.stop(); await dashboard?.stop(); await api?.stop(); await relay?.stop();
  for (const action of cleanup.reverse()) await action();
}
