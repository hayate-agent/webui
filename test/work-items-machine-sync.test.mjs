// Server-side Work Items sync of the WebUI backend against an agent API that only knows the machine grant routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startCentralWorkItems } from '../server/work-items/index.mjs';
import { createMachineSync, projectAssignment } from '../server/work-items/sync.mjs';
import { createHash } from 'node:crypto';
import { stableUuid as browserUuid } from '../dashboard/public/work-items-central.js';
// Synchronous twin of the browser's stableUuid (asserted equal below), for the fake agent API.
const stableUuid = (key, salt) => { const b = createHash('sha256').update(`${salt}\n${key}`).digest().subarray(0, 16); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

const TOKEN = 'T'.repeat(43), ORIGIN = 'https://webui.example';
const agent = id => ({ kind: 'agent', id });

async function agentApi(t, { roster }) {
  const calls = [], chats = new Map(), sends = [];
  const api = { calls, chats, sends, roster, dropAnswer: 0, refuse: false, starting: 0, enroll: undefined };
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'Unknown or revoked Work Items machine grant' });
    if (req.url === '/api/work-items-machine/v1/agents') { const r = api.roster(); return r.raw ? (res.writeHead(r.status), res.end(r.raw)) : send(200, r); }
    const m = /^\/api\/work-items-machine\/v1\/agents\/([^/]+)\/(connect|install|assignment)$/.exec(req.url);
    if (!m) return send(404, {});
    const [, agentId, operation] = m;
    if (operation === 'connect') {
      await api.enroll?.(body);
      return send(200, { status: 'accepted', connected: true, connection: body.connection });
    }
    if (api.refuse) return send(502, { error: 'The agent did not accept the request; the outcome may be unknown, retry with the same key' });
    if (body.async && api.starting > 0) { api.starting--; return send(202, { status: 'starting', retryAfterMs: 1 }); }
    const connection = api.roster().connection;
    const key = operation === 'install' ? `wi-install-${connection}-${agentId}-${body.day}` : `wi-assign-${connection}-${agentId}-${body.eventId}`;
    const streamId = stableUuid(key, 'chat'), messageId = stableUuid(key, 'message');
    if (!chats.has(streamId)) chats.set(streamId, { agentId, kind: operation });
    if (!sends.includes(messageId)) sends.push(messageId);
    if (api.dropAnswer > 0) { api.dropAnswer--; return req.socket.destroy(); } // accepted, but the answer is lost
    send(200, { status: 'accepted', streamId, messageId });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  api.url = `http://127.0.0.1:${server.address().port}`;
  return api;
}
const directoryOf = async t => { const d = await mkdtemp(path.join(tmpdir(), 'wi-machine-')); t.after(() => rm(d, { recursive: true, force: true })); return d; };
const sync = (service, api, extra = {}) => createMachineSync({ service, origin: ORIGIN, api: api.url, token: async () => TOKEN, sleep: async () => {}, ...extra });
async function assign(service, to) {
  const { users } = await service.tool({ kind: 'operator' }, 'list_assignable_users', {});
  const ref = users.find(u => u.name === to).ref;
  const task = await service.tool(agent('peter'), 'create_task', { title: `For ${to}`, assignees: [ref] }); assert.equal(task.ok, true, JSON.stringify(task));
  return task;
}

test('slow assignment does not block a second agent; probes bind exact events and never start orders', {timeout:3000}, async () => {
  const agents=['first','second'].map(id=>({id,grantExpiresAt:Date.now()+60000}));
  const deliveries=agents.map(({id},index)=>({agentId:id,events:[{id:index+1,task:{ref:id}}]}));
  const acked=[], probes=[];
  let observed, release,execution;
  const slow=new Promise(resolve=>{release=resolve;});
  const service={connection:'test',agents:()=>agents,agent:id=>agents.find(a=>a.id===id),syncAgents(){},
    pending:id=>deliveries.find(d=>d.agentId===id).events,ack:id=>acked.push(id),
    inspections:()=>[{agent:'first',event:11,stream:'old'},{agent:'second',event:12,stream:'current'}],
    supervise:(map,states)=>{observed=map;execution=states;}};
  const request=async (url,options)=>{
    const reply=data=>({status:200,bytes:Buffer.from(JSON.stringify(data))});
    if(url.pathname.endsWith('/agents'))return reply({connection:'test',agents});
    if(url.pathname.endsWith('/settled')){
      const body=JSON.parse(options.body); probes.push(body);
      if(body.eventId===11 && body.assignmentState)return {status:400,bytes:Buffer.from('{}')};
      if(body.eventId===11)return reply({settled:true});
      return reply({settled:true,assignmentState:{version:1,counts:{running:0,ready:0,paused:1,blocked:1,completed:0,cancelled:0},questions:1,held:0,assessments:0}});
    }
    if(!url.pathname.endsWith('/assignment'))throw Error('unexpected operation');
    if(url.pathname.endsWith('first/assignment'))await slow;
    else release();
    return reply({status:'accepted',streamId:'s',messageId:'m'});
  };
  const out=await sync(service,{url:ORIGIN},{request,setup:{deliveries:()=>deliveries}}).run();
  assert.deepEqual(out.failed,[]);
  assert.deepEqual(probes,[{eventId:11,streamId:'old',assignmentState:1},{eventId:12,streamId:'current',assignmentState:1},{eventId:11,streamId:'old'}]);
  assert.equal(execution.get(12).state,'question');
  assert.deepEqual([...observed],[[11,true]]);
  assert.deepEqual(acked.sort(),[1,2]);
});

test('machine sync: own grant only (no cookie/origin), roster, connector enrollment and install chat', async t => {
  const wi = await startCentralWorkItems({ directory: await directoryOf(t), id: 'instance-aaaa-1111', label: 'A', log: () => {} }); t.after(() => wi.stop());
  const connection = wi.service.connection;
  const api = await agentApi(t, { roster: () => ({ connection, agents: [{ id: 'peter', name: 'Peter', features: ['work-items-central-v1'] }, { id: 'hermes', name: 'Hermes', features: ['async-chat-create-v1'] }] }) });
  api.starting = 2;
  api.enroll = ({ code }) => {
    const key = createHash('sha256').update(code).digest('hex');
    const record = wi.service.record('enrollment', key);
    assert.equal(record.automatic, true);
    const grant = wi.service.issueGrant(record.agentId, { setupUntil: record.expiresAt });
    wi.service.record('enrollment', key, { ...record, used: true, grantId: grant.id });
  };
  const out = await sync(wi.service, api).run();
  assert.equal(out.roster, 'ok'); assert.deepEqual(out.connected, ['peter']); assert.deepEqual(out.prompted, ['hermes']); assert.deepEqual(out.failed, []);
  for (const call of api.calls) {
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers.cookie, undefined); assert.equal(call.headers.origin, undefined); assert.equal(call.headers['sec-fetch-site'], undefined);
  }
  const connect = api.calls.find(c => c.url.endsWith('/peter/connect'));
  assert.equal(connect.body.endpoint, `${ORIGIN}/api/work-items/v1/enroll`); assert.equal(connect.body.connection, connection); assert.match(connect.body.code, /^[A-Za-z0-9_-]{32}$/);
  assert.ok(wi.service.agent('peter').grantExpiresAt > Date.now());
  const installs = api.calls.filter(c => c.url.endsWith('/hermes/install'));
  assert.equal(installs.length, 3); assert.equal(installs[0].body.async, true);
  assert.deepEqual(Object.keys(installs[0].body).sort(), ['async', 'code', 'day']);
  assert.match(installs[0].body.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(installs.every(c => c.body.code === installs[0].body.code));
  // Once a day: the next pass does not prompt again.
  assert.deepEqual((await sync(wi.service, api).run()).prompted, []);
});

test('machine sync: a failed, malformed, foreign or unauthorized roster is no roster and disconnects nobody', async t => {
  const wi = await startCentralWorkItems({ directory: await directoryOf(t), id: 'instance-aaaa-1111', label: 'A', log: () => {} }); t.after(() => wi.stop());
  const connection = wi.service.connection;
  wi.service.syncAgents([{ id: 'peter', name: 'Peter', features: ['work-items-central-v1'] }, { id: 'hermes', name: 'Hermes', features: ['work-items-central-v1'] }]);
  const api = await agentApi(t, { roster: () => ({ status: 502, raw: '{"error":"Agent hub unavailable"}' }) });
  const connected = () => wi.service.agents().filter(a => a.connected).map(a => a.id).sort();
  for (const answer of [{ status: 502, raw: '{"error":"x"}' }, { status: 200, raw: 'not json' }, { status: 200, raw: '{"connection":"' + connection + '"}' },
    { connection: 'webui-ffffffffffffffff', agents: [] }, { connection, agents: [null] }]) {
    api.roster = () => answer;
    const out = await sync(wi.service, api).run();
    assert.equal(out.roster, 'unavailable', JSON.stringify(answer)); assert.deepEqual(connected(), ['hermes', 'peter']);
  }
  // A probe that failed (features null) keeps what the agent announced before.
  api.roster = () => ({ connection, agents: [{ id: 'peter', name: 'Peter', features: null }, { id: 'hermes', name: 'Hermes', features: ['work-items-central-v1'] }] });
  assert.equal((await sync(wi.service, api).run()).roster, 'ok'); assert.deepEqual(wi.service.agent('peter').features, ['work-items-central-v1']);
  // Unauthorized (revoked/missing grant): nothing else is attempted, nobody is disconnected.
  api.calls.length = 0;
  const out = await sync(wi.service, api, { token: async () => 'R'.repeat(43) }).run();
  assert.equal(out.roster, 'unauthorized'); assert.equal(api.calls.length, 1); assert.deepEqual(connected(), ['hermes', 'peter']);
  const none = await sync(wi.service, api, { token: async () => undefined }).run();
  assert.equal(none.roster, 'unauthorized'); assert.equal(api.calls.length, 1);
  // A valid empty roster IS authoritative.
  api.roster = () => ({ connection, agents: [] });
  assert.equal((await sync(wi.service, api).run()).roster, 'ok'); assert.deepEqual(connected(), []);
});

test('machine sync: one delivery per event, acked only after acceptance; lost answer and restart reuse the same chat and message', async t => {
  const directory = await directoryOf(t);
  let wi = await startCentralWorkItems({ directory, id: 'instance-aaaa-1111', label: 'A', log: () => {} });
  const connection = wi.service.connection;
  // Connector agents: their setup is the enrollment (connect), so every chat in this test is an assignment.
  const api = await agentApi(t, { roster: () => ({ connection, agents: [{ id: 'peter', name: 'Peter', features: ['work-items-central-v1'] }, { id: 'hermes', name: 'Hermes', features: ['work-items-central-v1'] }] }) });
  api.refuse = true; // deliveries are refused by the target for now
  await sync(wi.service, api).run();
  const { task } = await assign(wi.service, 'Hermes');
  assert.equal(wi.service.pending('hermes').length, 1);
  // 1) The target refuses: no acceptance, no ack.
  let out = await sync(wi.service, api).run();
  assert.deepEqual(out.delivered, []); assert.ok(out.failed.some(f => f.step === 'delivery' && f.status === 502)); assert.equal(wi.service.pending('hermes').length, 1);
  api.refuse = false;
  // 2) The target accepts, but the answer is lost: no ack; the event stays pending.
  api.dropAnswer = 1;
  out = await sync(wi.service, api).run();
  assert.deepEqual(out.delivered.filter(d => d.agentId === 'hermes'), []); assert.equal(wi.service.pending('hermes').length, 1);
  const seq = wi.service.pending('hermes')[0].id, key = `wi-assign-${connection}-hermes-${seq}`;
  const first = api.calls.filter(c => c.url.endsWith('/assignment')).at(-1);
  assert.deepEqual(first.body, { eventId: seq, taskRef: task.ref });
  // 3) Accepted, but the backend dies before the ack.
  out = await sync(wi.service, api, { beforeAck: () => { throw Error('crash before ack'); } }).run();
  assert.equal(wi.service.pending('hermes').length, 1);
  wi.stop();
  // 4) Restart on the same data: the same event, the same key, the same chat and message; then acked.
  wi = await startCentralWorkItems({ directory, id: 'instance-aaaa-1111', label: 'A', log: () => {} }); t.after(() => wi.stop());
  out = await sync(wi.service, api).run();
  const hermes = out.delivered.find(d => d.agentId === 'hermes');
  assert.deepEqual(hermes, { agentId: 'hermes', events: [seq], streamId: stableUuid(key, 'chat'), messageId: stableUuid(key, 'message') });
  assert.equal(wi.service.pending('hermes').length, 0);
  // At the target: every attempt used the same key, so ONE chat and ONE message exist for this assignment.
  const attempts = api.calls.filter(c => c.url.endsWith('/hermes/assignment'));
  assert.ok(attempts.length >= 4);
  for (const attempt of attempts) assert.deepEqual(attempt.body, first.body);
  assert.equal([...api.chats.values()].filter(c => c.kind === 'assignment' && c.agentId === 'hermes').length, 1);
  assert.equal(api.sends.filter(id => id === stableUuid(key, 'message')).length, 1);
  // Nothing is delivered again after the ack.
  const before = api.calls.length; out = await sync(wi.service, api).run();
  assert.deepEqual(out.delivered.filter(d => d.agentId === 'hermes'), []); assert.equal(api.calls.filter((c, i) => i >= before && c.url.endsWith('/assignment')).length, 0);
});

test('machine sync: the browser path and the agent API name the same delivery', { skip: !process.env.HAYATE_PLUGINS_ROOT && 'set HAYATE_PLUGINS_ROOT' }, async () => {
  // The browser dashboard uses stableUuid(key, 'chat'|'message') with the same key; the agent API must derive the same ids.
  const key = 'wi-assign-webui-0123456789abcdef-hermes-7';
  const { stableUuid: server } = await import(pathToFileURL(path.join(process.env.HAYATE_PLUGINS_ROOT, 'dashboard-api/work-items-machine.mjs')));
  for (const salt of ['chat', 'message']) { assert.equal(server(key, salt), await browserUuid(key, salt)); assert.equal(stableUuid(key, salt), await browserUuid(key, salt)); }
  assert.match(stableUuid(key, 'chat'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('v2 negotiation: exact direct receipt, reasons before counters and no legacy retry grant',async()=>{
  const raw={version:2,counts:{running:0,ready:0,paused:0,blocked:0,cancelled:0,completed:0},questions:0,held:0,assessments:0,answered:0,reasons:[],direct:{state:'unavailable',effects:'clear',recovered:true,token:'private'}};
  assert.equal(projectAssignment(raw,false),undefined);
  assert.equal(projectAssignment({...raw,counts:{...raw.counts,ready:1},reasons:['order_unresolved']},true).state,'held');
  const graph={...raw,direct:undefined,counts:{...raw.counts,completed:3,ready:1,blocked:2},reasons:['dependency']};
  assert.equal(projectAssignment(graph,true).state,'queued');
  assert.equal(projectAssignment({...graph,reasons:['order_unresolved','dependency']},true).state,'held');
  assert.equal(projectAssignment({...raw,reasons:['injected']},true),undefined);
  const agents=[{id:'runner',features:['assignment-state-v2'],grantExpiresAt:Date.now()+60000}];
  const event={id:19,managed:true,task:{ref:'ref'},requirement:{capability:'forgejo.review',account:'bot',repository:'https://host/org/repo'}};
  let sent,probe,observed;
  const service={connection:'test',agents:()=>agents,agent:()=>agents[0],syncAgents(){},pending:()=>[event],ack(){},
    inspections:()=>[{agent:'runner',event:11,stream:'chat'}],supervise:(map,states)=>{observed=states.get(11);}};
  const request=async(url,options)=>{
    const reply=data=>({status:200,bytes:Buffer.from(JSON.stringify(data))});
    if(url.pathname.endsWith('/agents'))return reply({connection:'test',agents});
    if(url.pathname.endsWith('/settled')){probe=JSON.parse(options.body);return reply({settled:true,assignmentState:raw});}
    sent=JSON.parse(options.body);return reply({status:'accepted',streamId:'s',messageId:'m'});
  };
  await sync(service,{url:ORIGIN},{request,setup:{deliveries:()=>[{agentId:'runner',events:[event]}]}}).run();
  assert.equal(probe.assignmentState,2);assert.deepEqual(sent,{eventId:19,taskRef:'ref',binding:2,requirement:event.requirement});
  assert.equal(observed.settled,true);assert.equal(observed.direct.token,undefined);assert.equal(observed.direct.recovered,true);
});
