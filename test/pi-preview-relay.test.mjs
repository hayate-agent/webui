import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';

test('relay advertises and forwards directory-specific ephemeral PI previews', async () => {
 const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-preview-relay-')));
 const a = path.join(root, 'a'), b = path.join(root, 'b'); await mkdir(a); await mkdir(b);
 const launches = []; let ws, failPreview = true;
 class FakeWS extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  constructor() { super(); ws = this; }
  send(text) { this.emit('response', JSON.parse(text)); }
  close() { this.readyState = 3; this.emit('close', 1000); }
  terminate() { this.close(); }
 }
 class FakeRpc extends EventEmitter {
  constructor(options) { super(); this.options = options; }
  async command(type) { if (failPreview) throw Error('temporary worker failure'); const id = path.basename(this.options.cwd); return type === 'get_state' ? { model: { provider: 'p', id }, thinkingLevel: id === 'a' ? 'low' : 'high' } : { models: [{ provider: 'p', id, reasoning: true }] }; }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory: root, roots: [root], sessionRoots: [root], executable: '/custom/pi', makeRpc: opts => { launches.push(opts); return new FakeRpc(opts); } });
 const stateFile = path.join(root, 'relay.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams'], expiresAt: Date.now() + 60000 }));
 let relay;
 try {
  relay = await startRelayClient({ stateFile, endpoint: 'https://relay.example', adapterOrigin: `http://127.0.0.1:${service.server.address().port}`, WebSocketClass: FakeWS, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
  const request = async (capability, input) => {
   const id = randomUUID();
   const response = new Promise(resolve => {
    const onResponse = value => { if (value.id === id) { ws.off('response', onResponse); resolve(value); } };
    ws.on('response', onResponse);
   });
   ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id, capability, input })), false);
   return response;
  };
  const features = await request('projects', { action: 'list' }); assert.equal(features.ok, true); assert.ok(features.result.features.includes('new-chat-model-v1'));
  assert.equal(launches.length, 0, 'discovery does not launch a preview');
  const streams = await request('streams', { action: 'list' });
  assert.ok(streams.result.features.includes('new-chat-model-v1'));
  assert.ok(streams.result.features.includes('async-chat-create-v1'));
  assert.equal((await request('streams', { action: 'new-chat-models', cwd: a })).ok, false);
  assert.ok((await request('projects', { action: 'resolve' })).result.features.includes('new-chat-model-v1'));
  failPreview = false;
  for (const [cwd, thinking] of [[a, 'low'], [b, 'high']]) {
   const response = await request('streams', { action: 'new-chat-models', cwd });
   assert.equal(response.ok, true); assert.deepEqual(response.result.current, { model: `p/${path.basename(cwd)}`, thinking });
  }
  assert.ok(launches.every(x => x.noSession && x.executable === '/custom/pi'));
  assert.deepEqual(launches.slice(-2).map(x => x.cwd), [a, b]);
 } finally { await relay?.stop(); await service.stop(); await rm(root, { recursive: true, force: true }); }
});
