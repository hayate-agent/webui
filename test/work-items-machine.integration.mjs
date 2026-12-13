// End to end without a browser or operator session in the loop: this WebUI backend's server-side Work Items sync, its
// own machine grant, the real agent API (dashboard-api over TLS) -> AgentHub -> HayateAdapter -> a loopback AgentLink
// target that is paired but NOT enrolled in Work Items and whose runtime writes its own answer.
// Run: HAYATE_PLUGINS_ROOT=<plugins checkout> node --test test/work-items-machine.integration.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startCentralWorkItems } from '../server/work-items/index.mjs';
import { createMachineSync } from '../server/work-items/sync.mjs';
import { stableUuid } from '../dashboard/public/work-items-central.js';
if (!process.env.HAYATE_PLUGINS_ROOT) throw Error('Set HAYATE_PLUGINS_ROOT to the backend Plugins checkout');
const load = file => import(pathToFileURL(path.join(process.env.HAYATE_PLUGINS_ROOT, file)));
const { setup } = await load('agent-link/test/fixture.mjs');
const { tlsFixture } = await load('dashboard-api/test/tls-fixture.mjs');
const WEBUI = 'https://webui.example';
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('deadline'); await new Promise(r => setTimeout(r, 25)); } }

test('server-side roster, first setup and delivery with the machine grant, to the target\'s own answer', async t => {
  const peers = await setup(t); peers.config.shareStandalone = true;
  const issued = await peers.target.issueCode('operator', { name: 'Target', capabilities: ['projects', 'streams', 'messages', 'activity'] });
  const agent = await peers.central.connect('operator', { adapter: 'hayate', endpoint: peers.origin, code: issued.code, name: 'Loopback target', color: '#112233' });
  const services = { 'agent-hub': { version: 1, implementation: peers.central } };
  const api = await tlsFixture({ extraServices: services }); t.after(() => api.stop());
  const directory = await mkdtemp(path.join(tmpdir(), 'wi-machine-e2e-')); t.after(() => rm(directory, { recursive: true, force: true }));
  let wi = await startCentralWorkItems({ directory, id: 'instance-e2e-0001', label: 'E2E', log: () => {} });
  const connection = wi.service.connection;
  // The operator issues THIS WebUI's grant once (its only use of the operator session); the backend keeps the token.
  const login = await api.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: api.password } });
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  const issuedGrant = await api.call('/api/workspace/work-items/machine-grants', { method: 'POST', headers: { Cookie }, body: { label: 'E2E', origin: WEBUI, connection } });
  assert.equal(issuedGrant.status, 201, issuedGrant.text); const grant = JSON.parse(issuedGrant.text);
  let token = grant.token;
  const ca = await readFile(api.network.certFile);
  const sync = (extra = {}) => createMachineSync({ service: wi.service, origin: WEBUI, api: api.origin, ca, servername: 'localhost', token: async () => token, log: () => {}, ...extra });

  // 1) Roster + first setup: the target has no Work Items connector, so it gets the install chat and answers in it.
  let out = await sync().run();
  assert.equal(out.roster, 'ok'); assert.deepEqual(out.failed, []); assert.deepEqual(out.prompted, [agent.id]);
  assert.equal(wi.service.agent(agent.id).connected, true);
  await until(() => peers.received.length === 1);
  assert.ok(peers.received[0].text.includes(`${WEBUI}/api/work-items/v1/enroll`)); assert.ok(peers.received[0].text.includes(connection));

  // 2) Assignment: accepted by the agent API is recorded only after the target took the message; the answer follows.
  const { users } = await wi.service.tool({ kind: 'operator' }, 'list_assignable_users', {});
  const task = await wi.service.tool({ kind: 'operator' }, 'create_task', { title: 'E2E task', assignees: [users.find(u => u.name === 'Loopback target').ref] });
  assert.equal(task.ok, true, JSON.stringify(task));
  const seq = wi.service.pending(agent.id)[0].id, key = `wi-assign-${connection}-${agent.id}-${seq}`;
  // Lost ACK: the target accepted, the backend dies before recording it.
  out = await sync({ beforeAck: () => { throw Error('crash before ack'); } }).run();
  assert.equal(out.failed.length, 1); assert.equal(wi.service.pending(agent.id).length, 1);
  await until(() => peers.received.length === 2);
  wi.stop(); wi = await startCentralWorkItems({ directory, id: 'instance-e2e-0001', label: 'E2E', log: () => {} }); t.after(() => wi.stop());
  // Retry after restart: the same chat and message, so the target is not asked twice; now acked.
  out = await sync().run();
  assert.equal(out.delivered.length, 1, JSON.stringify(out)); assert.deepEqual(out.delivered[0].events, [seq]);
  assert.equal(out.delivered[0].messageId, await stableUuid(key, 'message'));
  assert.equal(wi.service.pending(agent.id).length, 0);
  await new Promise(r => setTimeout(r, 200)); assert.equal(peers.received.length, 2);
  assert.ok(peers.received[1].text.includes(task.task.ref));
  assert.ok(!peers.received[1].text.includes('E2E task'), 'no caller-supplied task title in the message');
  const page = await until(async () => { const p = await peers.central.request('operator', agent.id, 'messages', { action: 'read', streamId: out.delivered[0].streamId }); return p.messages.some(m => m.text === 'Remote answer') && p; });
  assert.deepEqual(page.messages.filter(m => m.role !== 'system').map(m => m.text === 'Remote answer' ? 'answer' : 'assignment'), ['assignment', 'answer']);
  const streams = (await peers.central.request('operator', agent.id, 'streams', { action: 'list' })).streams;
  assert.equal(streams.filter(s => s.title === 'Work Items assignment').length, 1);

  // 3) Roster failure (agent hub gone) is not authoritative: nobody is disconnected.
  delete services['agent-hub'];
  out = await sync().run(); assert.equal(out.roster, 'unavailable'); assert.equal(wi.service.agent(agent.id).connected, true);
  services['agent-hub'] = { version: 1, implementation: peers.central };

  // 4) Revocation: the operator revokes; the next pass is refused at once and changes nothing.
  const revoked = await api.call(`/api/workspace/work-items/machine-grants/${grant.id}`, { method: 'DELETE', headers: { Cookie, Origin: api.origin, 'X-Hayate-WebUI': '1' } });
  assert.equal(revoked.status, 200, revoked.text);
  const task2 = await wi.service.tool({ kind: 'operator' }, 'create_task', { title: 'After revoke', assignees: [users.find(u => u.name === 'Loopback target').ref] });
  assert.equal(task2.ok, true);
  out = await sync().run();
  assert.equal(out.roster, 'unauthorized'); assert.deepEqual(out.delivered, []); assert.equal(wi.service.pending(agent.id).length, 1);
  assert.equal(wi.service.agent(agent.id).connected, true); assert.equal(peers.received.length, 2);
  token = undefined; assert.equal((await sync().run()).roster, 'unauthorized');
});
