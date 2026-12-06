import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';

test('stream discovery preserves draft-model capability without creating a preview or chat', async () => {
 let socket, previews = 0;
 let available = true, legacy = false;
 class Socket extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  constructor() { super(); socket = this; }
  send(text) { this.emit('answer', JSON.parse(text)); }
  close() { this.readyState = 3; this.emit('close', 1008); }
  terminate() { this.close(); }
 }
 const server = createServer((req, res) => {
  if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (req.url === '/api/pi/capabilities') { if (legacy) res.statusCode = 404; res.end(JSON.stringify({ features: available ? ['new-chat-model-v1'] : [] })); return; }
  if (req.url === '/api/pi/sessions') { assert.equal(req.method, 'GET'); res.end('{"sessions":[]}'); return; }
  previews++; res.statusCode = 409; res.end('{"error":"worker limit"}');
 });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-draft-discovery-'));
 const stateFile = path.join(directory, 'relay.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams'], expiresAt: Date.now() + 60000 }));
 let client;
 try {
  client = await startRelayClient({ stateFile, endpoint: 'https://relay.example', adapterOrigin: `http://127.0.0.1:${server.address().port}`, WebSocketClass: Socket, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
  const request = async capability => {
   const answer = once(socket, 'answer');
   socket.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability, input: { action: 'list' } })), false);
   const response = (await answer)[0]; assert.equal(response.ok, true); return response.result;
  };
  for (const capability of ['projects', 'streams', 'streams']) assert.ok((await request(capability)).features.includes('new-chat-model-v1'), capability);
  available = false;
  assert.equal((await request('streams')).features.includes('new-chat-model-v1'), false, 'older adapter is not falsely advertised');
  legacy = true;
  for (const capability of ['streams', 'projects']) assert.equal((await request(capability)).features.includes('new-chat-model-v1'), false, 'a legacy adapter at capacity keeps its roster');
  assert.equal(previews, 0, 'discovery neither previews nor creates a worker');
 } finally {
  await client?.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true });
 }
});
