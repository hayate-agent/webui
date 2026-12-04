import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import connector from '../pi-adapter/extension.mjs';
import { createOwnerServer } from '../pi-adapter/owner-server.mjs';
import { createPiService } from '../pi-adapter/service.mjs';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';
import { createStreamState } from '../dashboard/public/stream-state.js';

// The chat header picks model and reasoning of ONE chat (neutral feature `session-model-v1`): PI sessions of both kinds, native console and RPC child.
const PLAIN = { provider: 'p', id: 'plain', reasoning: false }, THINKER = { provider: 'p', id: 'thinker', reasoning: true }, BIG = { provider: 'q', id: 'big/x', reasoning: true, thinkingLevelMap: { xhigh: 'x' } };
const LIST = [PLAIN, THINKER, BIG];

test('a native console answers the list and switches model and reasoning like PI\'s own picker; busy and bad choices change nothing', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-model-')), prior = process.env.PI_WEBUI_BRIDGE_DIR;
  process.env.PI_WEBUI_BRIDGE_DIR = directory;
  const server = await createOwnerServer(directory), handlers = new Map();
  let busy = false, model = PLAIN, level = 'off', scoped = [];
  const sets = [];
  const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, get model() { return model; }, get scopedModels() { return scoped; },
    modelRegistry: { getAvailable: () => LIST, find: (provider, id) => LIST.find(item => item.provider === provider && item.id === id) },
    sessionManager: { getSessionId: () => 'native-1', getSessionName: () => 'Native', getBranch: () => [], getLeafId: () => null } };
  connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: () => {}, setSessionName: () => {},
    setModel: async value => { sets.push(['model', value.provider + '/' + value.id]); model = value; return true; }, getThinkingLevel: () => level, setThinkingLevel: value => { sets.push(['level', value]); level = value; } });
  try {
    const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
    assert.ok(server.list()[0].features.includes('session-model-v1'), 'the connector announces the feature');
    assert.deepEqual(await server.command('native-1', 'models'), { models: [{ ref: 'p/plain', reasoning: ['off'] }, { ref: 'p/thinker', reasoning: ['off', 'minimal', 'low', 'medium', 'high'] }, { ref: 'q/big/x', reasoning: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] }], current: { model: 'p/plain', thinking: 'off' } });
    assert.deepEqual(await server.command('native-1', 'choose-model', { model: 'q/big/x', thinking: 'xhigh' }), { current: { model: 'q/big/x', thinking: 'xhigh' } });
    assert.deepEqual(sets, [['model', 'q/big/x'], ['level', 'xhigh']]);
    sets.length = 0;
    for (const bad of [{ model: 'nobody/none' }, { thinking: 'max' }, { thinking: 'turbo' }, {}, { model: 5 }]) await assert.rejects(server.command('native-1', 'choose-model', bad), /rejected/, JSON.stringify(bad));
    busy = true; await assert.rejects(server.command('native-1', 'choose-model', { thinking: 'low' }), /rejected/, 'a working session is not switched');
    assert.deepEqual(sets, [], 'refusals changed nothing'); busy = false;
    scoped = [{ model: THINKER }];
    assert.deepEqual((await server.command('native-1', 'models')).models.map(item => item.ref), ['p/thinker'], 'scoped models: only what PI\'s own picker offers');
    await assert.rejects(server.command('native-1', 'choose-model', { model: 'p/plain' }), /rejected/, 'a model outside the scope is refused');
  } finally { handlers.get('session_shutdown')?.(); await server.close(); await rm(directory, { recursive: true, force: true }); if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior; }
});

test('the gateway lists and switches for an RPC child and for a native console; a saved chat is refused with a fixed word', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-model-gw-'));
  const sent = []; let state = { model: PLAIN, thinkingLevel: 'off', isStreaming: false, sessionFile: path.join(directory, 's.jsonl') };
  class Fake extends EventEmitter {
    id = 'rpc-1'; cwd = directory; busy = false;
    async ready() { return { sessionId: this.id }; }
    async snapshot() { return { entries: [
      { id: 'u', parentId: null, type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
      { id: 'm', parentId: 'u', type: 'model_change', provider: state.model.provider, modelId: state.model.id },
      { id: 't', parentId: 'm', type: 'thinking_level_change', thinkingLevel: state.thinkingLevel },
    ], leafId: 't', busy: false }; }
    async command(type, data) {
      sent.push([type, data]);
      if (type === 'get_available_models') return { models: LIST };
      if (type === 'get_state') return state;
      if (type === 'set_model') { state = { ...state, model: LIST.find(item => item.provider === data.provider && item.id === data.modelId) }; return state.model; }
      if (type === 'set_thinking_level') { state = { ...state, thinkingLevel: data.level }; return {}; }
      return {};
    }
    async close() { this.emit('exit'); }
  }
  const fake = new Fake();
  const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: () => fake });
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  const subscriptions = [];
  try {
    assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
    const listed = await (await fetch(origin + '/api/pi/sessions/rpc-1/models')).json();
    assert.deepEqual(listed.models.map(item => item.ref), ['p/plain', 'p/thinker', 'q/big/x']); assert.deepEqual(listed.current, { model: 'p/plain', thinking: 'off' });
    const page = await (await fetch(origin + '/api/pi/sessions/rpc-1/snapshot?view=remote')).json();
    const clients = [0, 1].map(() => { const client = createStreamState({ fetchChanges: async () => ({}), reload: () => {} }); client.reset('rpc-1', page); return client; });
    // Two independent SSE connections, not a manually duplicated changes response.
    for (const client of clients) {
      const controller = new AbortController(); subscriptions.push(controller);
      const response = await fetch(origin + '/api/pi/events', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
      assert.equal(response.status, 200);
      const reader = response.body.getReader(), decoder = new TextDecoder();
      client.nextUsage = (async () => {
        let pending = '';
        while (true) {
          const { value, done } = await reader.read(); if (done) throw Error('SSE closed before usage.update');
          pending += decoder.decode(value, { stream: true });
          let end;
          while ((end = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, end); pending = pending.slice(end + 2);
            if (!frame.startsWith('data: ')) continue;
            const message = JSON.parse(frame.slice(6));
            if (message.type !== 'stream') continue;
            client.receive(message.envelope);
            if (message.envelope.kind === 'usage.update') return message.envelope.data.usage;
          }
        }
      })();
    }
    sent.length = 0;
    const done = await post('/api/pi/sessions/rpc-1/model', { model: 'q/big/x', thinking: 'xhigh' });
    assert.equal(done.status, 200); assert.deepEqual((await done.json()).current, { model: 'q/big/x', thinking: 'xhigh' });
    // No session file exists yet: a fresh read must retain the conversation and
    // report the current model without requesting an unbounded RPC history.
    const afterChoice = await fetch(origin + '/api/pi/sessions/rpc-1/snapshot?view=remote');
    assert.equal(afterChoice.status, 200);
    const currentPage = await afterChoice.json();
    assert.equal(currentPage.messages.at(-1).id, 'u');
    assert.equal(currentPage.usage.provider, 'q');
    assert.equal(currentPage.usage.model, 'big/x');
    assert.equal(currentPage.usage.thinkingLevel, 'xhigh');
    assert.equal(sent.some(([type]) => type === 'get_entries'), false);
    assert.deepEqual(sent.filter(([type]) => type.startsWith('set_')), [['set_model', { provider: 'q', modelId: 'big/x' }], ['set_thinking_level', { level: 'xhigh' }]], 'a model id with a slash stays whole');
    const updates = await Promise.all(clients.map(client => client.nextUsage));
    for (let i = 0; i < clients.length; i++) {
      assert.equal(updates[i].provider, 'q'); assert.equal(updates[i].model, 'big/x'); assert.equal(updates[i].thinkingLevel, 'xhigh');
      assert.deepEqual(clients[i].view.usage, updates[i]);
    }
    sent.length = 0;
    for (const [body, code] of [[{ model: 'nobody/none' }, 'unknown-model'], [{ thinking: 'max' }, 'unsupported-reasoning'], [{}, 'nothing-chosen'], [{ model: 5 }, 'invalid']]) {
      const refused = await post('/api/pi/sessions/rpc-1/model', body); assert.equal(refused.status, 409, JSON.stringify(body)); assert.equal((await refused.json()).code, code);
    }
    fake.busy = true; assert.equal((await (await post('/api/pi/sessions/rpc-1/model', { thinking: 'low' })).json()).code, 'busy'); fake.busy = false;
    assert.deepEqual(sent.filter(([type]) => type.startsWith('set_')), [], 'refusals changed nothing');
    assert.equal((await fetch(origin + '/api/pi/sessions/rpc-1/model')).status, 405); assert.equal((await post('/api/pi/sessions/rpc-1/models', {})).status, 405);
    const evil = await fetch(origin + '/api/pi/sessions/rpc-1/model', { method: 'POST', headers: { origin: 'http://evil.test', 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: '{"thinking":"low"}' }); assert.equal(evil.status, 403);
    const saved = await fetch(origin + '/api/pi/sessions/disk_unknown/models'); assert.equal(saved.status, 409); assert.equal((await saved.json()).code, 'not-available');
  } finally { for (const controller of subscriptions) controller.abort(); await service.stop(); await rm(directory, { recursive: true, force: true }); }
});

test('the relay translates the two neutral actions to the two routes; models is a read, model carries only its two fields', async () => {
  const seen = []; let ws;
  class FakeWS extends EventEmitter { readyState = 1; bufferedAmount = 0; constructor() { super(); ws = this; } send(text) { this.emit('response', JSON.parse(text)); } close() { this.readyState = 3; this.emit('close', 1008); } terminate() { this.readyState = 3; this.emit('close', 1000); } }
  const local = createServer(async (req, res) => {
    if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
    let raw = ''; for await (const chunk of req) raw += chunk; seen.push([req.method, req.url, raw]);
    res.end(JSON.stringify({ models: [], current: { model: null, thinking: null } }));
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-model-')), stateFile = path.join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages'], expiresAt: Date.now() + 60000 }));
  let client;
  try {
    client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
    const neutral = async (capability, input) => { const answer = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability, input })), false); return (await answer)[0]; };
    assert.ok((await neutral('projects', { action: 'list' })).result.features.includes('session-model-v1'));
    assert.equal((await neutral('messages', { action: 'models', streamId: 'abc' })).ok, true);
    assert.equal((await neutral('messages', { action: 'model', streamId: 'abc', model: 'p/thinker', thinking: 'high' })).ok, true);
    assert.deepEqual(seen.filter(([, url]) => /models?$/.test(url)).map(([method, url, body]) => [method, url, body && JSON.parse(body)]), [['GET', '/api/pi/sessions/abc/models', ''], ['POST', '/api/pi/sessions/abc/model', { model: 'p/thinker', thinking: 'high' }]]);
    seen.length = 0;
    for (const input of [{ streamId: '../x', model: 'a/b' }, { streamId: 'abc' }, { streamId: 'abc', model: 5 }, { streamId: 'abc', thinking: ['high'] }, { streamId: 'abc', model: 'x'.repeat(201) }, { streamId: 'abc', model: 'a/b', route: '/api/pi/sessions' }, { streamId: 'abc', model: 'a/b', body: { x: 1 } }])
      assert.equal((await neutral('messages', { action: 'model', ...input })).ok, false, JSON.stringify(input).slice(0, 60));
    assert.equal((await neutral('messages', { action: 'models', streamId: '../x' })).ok, false);
    assert.deepEqual(seen, [], 'a malformed ask never reaches the adapter');
    const bounded = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('relay closed the connection')), 3000))]);
    for (let index = 0; index < 4100; index++) assert.equal((await bounded(neutral('messages', { action: 'models', streamId: 'abc' }))).ok, true, 'the list is a read, not a mutation');
  } finally { await client?.stop(); await new Promise(resolve => local.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});
