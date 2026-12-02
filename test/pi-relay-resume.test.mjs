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

// The relay passes a refusal of "continue this saved session" on as ONE fixed word. The adapter's own text never leaves the machine.
test('streams/resume: success keeps the chat on the dashboard under the live id; a conflict travels as a fixed code', async () => {
  let ws, answer = { status: 201, body: { id: 'live-1' } }; const posts = [], bodies = [];
  class FakeWS extends EventEmitter { readyState = 1; bufferedAmount = 0; constructor() { super(); ws = this; } send(text) { this.emit('response', JSON.parse(text)); } close() { this.readyState = 3; this.emit('close', 1008); } terminate() { this.readyState = 3; this.emit('close', 1000); } }
  const local = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/pi/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return res.write(': ready\n\n'); }
    if (req.method === 'POST' && /\/resume$/.test(req.url)) { let raw = ''; for await (const chunk of req) raw += chunk; bodies.push(JSON.parse(raw)); posts.push(req.url); res.statusCode = answer.status; return res.end(JSON.stringify(answer.body)); }
    res.end(JSON.stringify({ sessions: [] }));
  });
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-resume-')), stateFile = path.join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages'], expiresAt: Date.now() + 60000 }));
  await writeFile(stateFile + '.chats.json', JSON.stringify({ version: 1, sessions: { disk_abc: { status: 'active' } } }));
  const client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin: `http://127.0.0.1:${local.address().port}`, WebSocketClass: FakeWS, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
  const ask = async input => { const reply = once(ws, 'response'); ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability: 'streams', input })), false); return (await reply)[0]; };
  try {
    const ok = await ask({ action: 'resume', streamId: 'disk_abc', acknowledged: true });
    assert.deepEqual(bodies.at(-1), { acknowledged: true }, 'the confirmation travels to the adapter');
    await ask({ action: 'resume', streamId: 'disk_abc' }); assert.deepEqual(bodies.at(-1), { acknowledged: false }, 'without it the adapter gets none');
    assert.equal(ok.ok, true); assert.deepEqual(ok.result, { id: 'live-1', projectId: null }); assert.equal(posts[0], '/api/pi/sessions/disk_abc/resume');
    const bindings = JSON.parse(await (await import('node:fs/promises')).readFile(stateFile + '.chats.json', 'utf8')).sessions;
    assert.equal(bindings['live-1']?.status, 'active', 'the live session takes the saved chat\'s place on the dashboard');
    answer = { status: 409, body: { error: 'free text of the adapter with /Users/secret/path', code: 'recently-written' } };
    const refused = await ask({ action: 'resume', streamId: 'disk_abc' });
    assert.equal(refused.ok, true); assert.deepEqual(refused.result, { refused: 'recently-written' });
    assert.ok(!JSON.stringify(refused).includes('secret'), 'the adapter text never leaves the machine');
    answer = { status: 409, body: { error: 'x', code: 'A bad code with spaces and /slashes' } };
    const hostile = await ask({ action: 'resume', streamId: 'disk_abc' });
    assert.equal(hostile.ok, false, 'an unknown or hostile code is no code');
    assert.equal((await ask({ action: 'resume', streamId: 'live-1' })).ok, false, 'only a saved session can be continued');
    assert.equal((await ask({ action: 'resume', streamId: '../x' })).ok, false);
  } finally { await client.stop?.(); local.closeAllConnections?.(); local.close(); await rm(dir, { recursive: true, force: true }); }
});
