import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, randomBytes } from 'node:crypto';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { startHermesRelay } from '../hermes-adapter/relay.mjs';

test('Hermes AgentLink frames negotiate deltas, enforce scope, retain connection for reads and stop on revocation', async t => {
 let socket, calls = 0;
 class Socket extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  constructor(url, protocol, options) { super(); socket = this; this.options = options; assert.equal(protocol, 'hayate.agent-link.v1'); assert.equal(url, 'wss://relay.example/api/agent-link/v1/connect'); }
  send(text) { this.emit('sent', JSON.parse(text)); }
  close(code) { this.readyState = 3; this.emit('close', code); }
  terminate() { this.close(1000); }
 }
 const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-relay-')); const stateFile = path.join(home, 'enrollment.json');
 await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60000, capabilities: ['messages'] }), { mode: 0o600 });
 const log = createEventLog(); const service = { log, async dispatch(capability, input, id) { calls++; assert.equal(capability, 'messages'); assert.ok(id); if (input.action === 'stop') throw Error('private command / host / credential must not leak'); return { records: [] }; } };
 const relay = await startHermesRelay({ endpoint: 'https://relay.example', stateFile, service, WebSocketClass: Socket });
 t.after(async () => { await relay.stop(); await rm(home, { recursive: true, force: true }); });
 const invoke = async input => { const response = once(socket, 'sent'); socket.emit('message', Buffer.from(JSON.stringify({ type: 'request', id: randomUUID(), capability: 'messages', input })), false); return (await response)[0]; };
 for (let i = 0; i < 4100; i++) assert.equal((await invoke({ action: 'work', streamId: 'session' })).ok, true);
 assert.equal(socket.readyState, 1); assert.equal(calls, 4100);
 for (let i = 0; i < 4100; i++) assert.equal((await invoke({ action: 'sessions', operation: 'set', sessionId: 'session', status: 'active' })).ok, true);
 assert.equal(socket.readyState, 1, 'bounded mutation transport cache does not permanently exhaust the connector');
 const refused = await invoke({ action: 'stop', streamId: 'session' }); assert.equal(refused.ok, false); assert.ok(!JSON.stringify(refused).includes('private'));
 socket.emit('message', Buffer.from(JSON.stringify({ type: 'features', features: ['stream-delta-v1'] })), false);
 const event = once(socket, 'sent'); log.append('session', 'text.delta', { delta: 'Native text' }); assert.equal((await event)[0].type, 'event');
 socket.close(4003); await relay.stop(); assert.equal(socket.readyState, 3);
});
