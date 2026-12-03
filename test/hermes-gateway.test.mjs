import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { HermesGateway, validateGrant } from '../hermes-adapter/gateway.mjs';
import { randomUUID } from 'node:crypto';

const contract = { capabilities: ['session-transcript-v1'], session_create: { sources: ['tui'], parameters: ['request_id', 'source', 'cwd'] } };
test('Hermes uses ticket-authenticated canonical WebSocket; fresh attach on reconnect, no request replay', async t => {
 let connects = 0, submissions = 0, connection;
 const server = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: protocols => protocols.has('hermes-gateway-v1') ? 'hermes-gateway-v1' : false });
 await once(server, 'listening');
 const tickets = [];
 server.on('connection', (ws, req) => {
  connection = ws; assert.equal(req.headers.origin, undefined); tickets.push(req.headers['sec-websocket-protocol']);
  ws.on('message', raw => { const frame = JSON.parse(raw); if (frame.method === 'prompt.submit') { submissions++; ws.close(); return; }
   ws.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: frame.method === 'runtime.describe' ? contract : { pong: true } }));
  });
 });
 const gateway = new HermesGateway({ reconnectMs: 10, attach: async () => ({ url: `ws://127.0.0.1:${server.address().port}/api/ws`, protocol: 'hermes-gateway-v1', protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.' + randomUUID()], endpoint: { profile_id: 'p', instance_id: 'i' + ++connects } }) });
 t.after(async () => { await gateway.stop(); for (const ws of server.clients) ws.terminate(); await new Promise(resolve => server.close(resolve)); });
 await gateway.start(); assert.equal(gateway.ready, true);
 const event = once(gateway, 'event'); connection.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { session_id: 's', seq: 1, type: 'tool.start', payload: {} } })); assert.equal((await event)[0].type, 'tool.start');
 const ready = once(gateway, 'ready'); await assert.rejects(gateway.request('prompt.submit', { session_id: 's', text: 'once' })); await ready;
 assert.equal(submissions, 1); assert.equal(connects, 2); assert.notEqual(tickets[0], tickets[1]);
 assert.deepEqual(await gateway.request('ping'), { pong: true });
});
test('valid JSON with invalid RPC shape closes the connection without throwing', async t => {
 let socket;
 const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
 server.on('connection', ws => { socket = ws; ws.on('message', raw => { const request = JSON.parse(raw); ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: contract })); }); });
 const gateway = new HermesGateway({ reconnectMs: 60000, attach: async () => ({ url: `ws://127.0.0.1:${server.address().port}/api/ws`, protocol: 'hermes-gateway-v1', protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.test'], endpoint: { profile_id: 'p', instance_id: 'i' } }) });
 t.after(async () => { await gateway.stop(); for (const ws of server.clients) ws.terminate(); await new Promise(resolve => server.close(resolve)); });
 await gateway.start(); const closed = once(gateway, 'disconnected'); socket.send('null'); await closed;
 assert.equal(gateway.ready, false);
});
test('native grant rejects arbitrary hosts, credentials, query tickets and protocol tricks', () => {
 const valid = { url: 'ws://127.0.0.1:1234/api/ws', protocol: 'hermes-gateway-v1', protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.fixture'], endpoint: { profile_id: 'p', instance_id: 'i' } };
 assert.equal(validateGrant(valid), valid);
 for (const url of ['ws://remote.example/api/ws', 'wss://127.0.0.1/api/ws', 'ws://user@127.0.0.1/api/ws', 'ws://127.0.0.1/api/ws?ticket=foo', 'ws://127.0.0.1/other']) assert.throws(() => validateGrant({ ...valid, url }));
 assert.throws(() => validateGrant({ ...valid, protocols: ['hermes-gateway-v1', 'other'] }));
});
