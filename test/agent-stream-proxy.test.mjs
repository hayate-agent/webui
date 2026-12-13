import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createDashboard } from '../server/server.mjs';

test('agent proxy forwards only the known stream negotiation token, preserves identity, drops unrelated headers', async t => {
  const seen = [];
  const backend = createServer();
  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.agent-link.v1' });
  backend.on('upgrade', (req, socket, head) => { seen.push(req.headers); wss.handleUpgrade(req, socket, head, ws => ws.send('ready')); });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
  t.after(async () => { await dashboard.stop(); for (const ws of wss.clients) ws.terminate(); wss.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); });
  const expected = { 'stream-delta-v1, future-untrusted': 'stream-delta-v1', 'durable-chat-v1,future-untrusted,stream-delta-v1': 'stream-delta-v1,durable-chat-v1' };
  for (const features of ['stream-delta-v1, future-untrusted', 'durable-chat-v1,future-untrusted,stream-delta-v1', 'future-untrusted', undefined]) {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', { headers: {
      Authorization: 'Bearer ' + 'x'.repeat(43), 'X-Hayate-Agent-ID': '11111111-1111-4111-8111-111111111111',
      ...(features ? { 'X-Hayate-Agent-Features': features } : {}), 'X-Forwarded-User': 'forged', 'X-Private': 'not-forwarded',
    } });
    await once(ws, 'message');
    const headers = seen.at(-1);
    assert.equal(headers['x-hayate-agent-features'], expected[features]);
    assert.equal(headers['x-hayate-agent-id'], '11111111-1111-4111-8111-111111111111');
    assert.equal(headers.authorization, 'Bearer ' + 'x'.repeat(43));
    assert.equal(headers['x-forwarded-user'], undefined); assert.equal(headers['x-private'], undefined);
    ws.close(); await once(ws, 'close');
  }
});
