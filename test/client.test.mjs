import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../dashboard/client.js';

test('headless client discovers a profile, reads agents and logs out', async () => {
  const calls = [];
  const client = createClient(async (path, body) => {
    calls.push([path, body]);
    if (path.endsWith('capabilities')) return { 'agent-hub': 1 };
    if (path.endsWith('agents')) return { agents: [{ id: 'a' }, { id: 'b' }] };
    return {};
  });
  await client.auth(); await client.login('user', 'example');
  const ws = await client.workspace();
  assert.deepEqual(await ws.agents(), [{ id: 'a' }, { id: 'b' }]);
  await ws.state(); await client.logout();
  assert.deepEqual(calls.map(([path]) => path), ['/api/auth', '/api/auth/login', '/api/workspace/capabilities', '/api/workspace/agents', '/api/workspace/state', '/api/auth/logout']);
});

test('coalesces reads within a profile only and isolates returned objects', async () => {
  let reads = 0;
  const client = createClient(async path => {
    if (path.endsWith('capabilities')) return { 'browser-live-v1': 1 };
    assert.match(path, /^\/api\/workspace\/agents\/a\/read\?/);
    reads++; return { items: [] };
  });
  const read = ws => ws.peerRequest('a', 'projects', { action: 'list' });
  const ws = await client.workspace(), other = await client.workspace();
  const [a, b] = await Promise.all([read(ws), read(ws), read(other)]);
  a.items.push(1); assert.deepEqual(b.items, []); assert.equal(reads, 2);
  await read(ws); assert.equal(reads, 3);
});

test('disconnect preserves command identity; chat and account setup bypass socket', async () => {
  const posts = [], frames = [];
  const ws = await createClient(async (path, body) => {
    if (!body) return { 'browser-commands-v1': 1 };
    posts.push(body); return 'ok';
  }).workspace({ command: frame => Boolean(frames.push(frame)) });
  const result = ws.peerRequest('a', 'streams', { action: 'stop' });
  ws.onClose(); assert.equal(await result, 'ok');
  assert.ok(frames[0].opId); assert.equal(posts[0].opId, frames[0].opId);
  await ws.peerRequest('a', 'messages', { action: 'send', id: 'stable' });
  await ws.peerRequest('a', 'messages', { action: 'hermes-mcp-server' });
  assert.equal(frames.length, 1); assert.equal(posts[1].input.id, 'stable'); assert.equal('opId' in posts[2], false);
});

test('legacy server uses plain POST; an expired session is never retried', async () => {
  let attempts = 0;
  const ws = await createClient(async (path, body) => {
    if (!body) return {};
    attempts++; assert.equal('opId' in body, false); throw Object.assign(Error('expired'), { status: 401 });
  }).workspace();
  assert.deepEqual(await ws.agents(), []);
  await assert.rejects(ws.peerRequest('a', 'streams', { action: 'create' }), { status: 401 });
  assert.equal(attempts, 1);
});
