import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const exec = promisify(execFile);
/** Same-user ticket bootstrap only. Never starts a second session runtime. */
export function nativeAttach({ executable = 'hermes', profile, startGateway = false } = {}) {
 return async () => {
  const args = [...(profile ? ['-p', profile] : []), 'gateway', 'attach', '--json', ...(startGateway ? ['--start'] : [])];
  let stdout;
  try { ({ stdout } = await exec(executable, args, { timeout: 75000, maxBuffer: 32768, windowsHide: true })); }
  catch { throw Error('Hermes gateway attach failed; check the local Hermes installation'); }
  try { return JSON.parse(stdout); } catch { throw Error('Invalid Hermes attach response'); }
 };
}
export function validateGrant(grant) {
 const url = new URL(grant?.url);
 if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.pathname !== '/api/ws' || url.search || url.hash || url.username || url.password
  || grant.protocol !== 'hermes-gateway-v1' || !Array.isArray(grant.protocols) || grant.protocols.length !== 2
  || grant.protocols[0] !== grant.protocol || !/^hermes-gateway-ticket\.[A-Za-z0-9_-]{1,2048}$/.test(grant.protocols[1])
  || typeof grant.endpoint?.profile_id !== 'string' || typeof grant.endpoint?.instance_id !== 'string') throw Error('Unsafe Hermes gateway grant');
 return grant;
}
/** Bounded JSON-RPC client. Reconnect obtains a NEW ticket; requests are never replayed. */
export class HermesGateway extends EventEmitter {
 constructor({ attach = nativeAttach(), WebSocketClass = WebSocket, timeoutMs = 20000, reconnectMs = 2000 } = {}) {
  super(); Object.assign(this, { attach, WebSocketClass, timeoutMs, reconnectMs }); this.pending = new Map(); this.counter = 0;
 }
 async start() { this.stopped = false; await this.connect(); return this; }
 async connect() {
  if (this.connecting) return this.connecting;
  this.connecting = this.open().finally(() => { this.connecting = undefined; });
  return this.connecting;
 }
 async open() {
  const grant = validateGrant(await this.attach());
  if (this.stopped) return;
  if (this.profileId && this.profileId !== grant.endpoint.profile_id) throw Error('Hermes profile changed; reconnect refused');
  this.profileId = grant.endpoint.profile_id; this.instanceId = grant.endpoint.instance_id;
  const socket = new this.WebSocketClass(grant.url, grant.protocols, { handshakeTimeout: 10000, maxPayload: 3 * 1024 * 1024, perMessageDeflate: false, followRedirects: false });
  this.socket = socket;
  socket.on('error', () => {});
  socket.on('message', (bytes, binary) => {
   if (binary) { socket.close(1008); return; }
   let frame; try { frame = JSON.parse(bytes.toString()); } catch { socket.close(1008); return; }
   if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.jsonrpc !== '2.0') { socket.close(1008); return; }
   if (frame.method === 'event' && frame.params && typeof frame.params === 'object') { this.emit('event', frame.params); return; }
   // Do not forward arbitrary server requests (sudo/secret etc.) to the browser.
   if (frame.method && frame.id !== undefined) { socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Client request unavailable' } })); return; }
   const pending = this.pending.get(frame.id); if (!pending) return;
   this.pending.delete(frame.id); clearTimeout(pending.timer);
   if (frame.error) pending.reject(Object.assign(Error('Hermes request refused'), { code: frame.error.code, reason: frame.error.data?.reason, nativeError: typeof frame.error.message === 'string' ? frame.error.message.slice(0, 4000) : undefined }));
   else pending.resolve(frame.result);
  });
  socket.on('close', () => {
   if (this.socket !== socket) return;
   this.ready = false; this.contract = undefined;
   for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(Error('Hermes connection lost; outcome may be unknown')); }
   this.pending.clear(); this.emit('disconnected'); this.schedule();
  });
  await new Promise((resolve, reject) => {
   const fail = () => { cleanup(); reject(Error('Hermes connection failed')); };
   const opened = () => { cleanup(); socket.protocol === 'hermes-gateway-v1' ? resolve() : (socket.terminate(), reject(Error('Hermes protocol mismatch'))); };
   const cleanup = () => { socket.off('open', opened); socket.off('error', fail); socket.off('close', fail); };
   socket.once('open', opened); socket.once('error', fail); socket.once('close', fail);
  });
  try {
   const contract = await this.request('runtime.describe', {});
   if (!contract?.session_create?.sources?.includes('tui') || !Array.isArray(contract.capabilities) || !contract.capabilities.includes('session-transcript-v1')) throw Error('Hermes canonical session/transcript support required');
   this.contract = contract; this.ready = true; this.emit('ready');
   this.heartbeat = setInterval(() => { void this.request('ping', {}).catch(() => socket.terminate()); }, 30000); this.heartbeat.unref?.();
  } catch (error) { socket.terminate(); throw error; }
 }
 schedule() {
  clearInterval(this.heartbeat); clearTimeout(this.retry);
  if (!this.stopped) { this.retry = setTimeout(() => { void this.connect().catch(() => this.schedule()); }, this.reconnectMs); this.retry.unref?.(); }
 }
 request(method, params = {}) {
  if (this.stopped || this.socket?.readyState !== 1 || this.pending.size >= 32) return Promise.reject(Error('Hermes gateway unavailable'));
  const id = ++this.counter;
  return new Promise((resolve, reject) => {
   const timer = setTimeout(() => { this.pending.delete(id); reject(Error('Hermes request timed out; outcome may be unknown')); }, this.timeoutMs);
   this.pending.set(id, { resolve, reject, timer });
   this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), error => { if (!error) return; clearTimeout(timer); this.pending.delete(id); reject(Error('Hermes send failed; outcome may be unknown')); });
  });
 }
 async stop() { this.stopped = true; clearTimeout(this.retry); clearInterval(this.heartbeat); this.socket?.terminate(); for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(Error('Hermes connector stopped')); } this.pending.clear(); }
}
