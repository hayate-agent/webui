import { WebSocket } from 'ws';
import { privateRead } from './state.mjs';
import { UUID } from './state.mjs';
export { enrollRelay } from '../pi-adapter/relay-client.mjs';
const CAPABILITIES = ['projects', 'streams', 'messages', 'activity'];
const readOnly = input => ['list', 'read', 'resolve', 'directories', 'changes', 'work', 'work-step', 'submission-status'].includes(input.action)
 || input.action === 'sessions' && ['list', 'preview'].includes(input.operation) || input.action === 'dashboard-tools' && (input.op === 'list' || input.op === 'call' && input.readOnly === true);

/** Existing outbound AgentLink protocol, with no public Hermes listener or browser-held credentials. */
export async function startHermesRelay({ endpoint, stateFile, service, WebSocketClass = WebSocket, reconnectMs = 2000 }) {
 const url = new URL(endpoint), state = await privateRead(stateFile);
 if (url.protocol !== 'https:' || url.origin !== endpoint || url.username || url.password || state.endpoint !== endpoint || !UUID.test(state.id ?? '')
  || !/^[A-Za-z0-9_-]{43}$/.test(state.token ?? '') || !Number.isSafeInteger(state.expiresAt)
  || !Array.isArray(state.capabilities) || state.capabilities.some(c => !CAPABILITIES.includes(c))) throw Error('Invalid Hermes relay enrollment');
 let socket, retry, heartbeat, invalidation, stopped = false, streaming = false; const pending = new Set(), seen = new Set();
 const send = frame => { if (!stopped && socket?.readyState === 1 && socket.bufferedAmount < 500000) { socket.send(JSON.stringify(frame)); return true; } return false; };
 const invalidate = () => {
  if (stopped || invalidation) return;
  invalidation = setTimeout(() => { invalidation = undefined; if (!send({ type: 'changed', revision: String(Date.now()) })) invalidate(); }, 100); invalidation.unref?.();
 };
 const unsubscribe = service.log.subscribe(envelope => { if (!streaming || !send({ type: 'event', envelope })) invalidate(); });
 function connect() {
  // Approved grants are controlled centrally; legacy deadlines are not local revocations.
  if (stopped) return;
  const current = new WebSocketClass(endpoint.replace(/^https:/, 'wss:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', {
   headers: { Authorization: 'Bearer ' + state.token, 'X-Hayate-Agent-ID': state.id, 'X-Hayate-Agent-Features': 'stream-delta-v1' },
   maxPayload: 262144, handshakeTimeout: 10000, perMessageDeflate: false, followRedirects: false,
  });
  socket = current; streaming = false;
  const alive = () => { clearTimeout(heartbeat); heartbeat = setTimeout(() => current.terminate(), 90000); heartbeat.unref?.(); };
  current.on('open', () => { alive(); invalidate(); }); current.on('ping', alive); current.on('error', () => {});
  current.on('unexpected-response', (_req, response) => { response.resume(); if ([401, 403].includes(response.statusCode)) stopped = true; current.terminate(); });
  current.on('close', code => { clearTimeout(heartbeat); streaming = false; if (code === 4003) stopped = true; if (!stopped) {
   // Reconnection is the connector's remaining work after the socket closes.
   // An unreferenced timer lets Node exit successfully before this can run.
   retry = setTimeout(connect, reconnectMs);
  } });
  current.on('message', (bytes, binary) => {
   let frame; try { frame = JSON.parse(bytes.toString()); } catch { current.close(1008); return; }
   if (!binary && frame.type === 'features' && Array.isArray(frame.features)) { streaming = frame.features.includes('stream-delta-v1'); return; }
   if (binary || frame.type !== 'request' || !UUID.test(frame.id ?? '') || !frame.input || typeof frame.input !== 'object' || Array.isArray(frame.input) || !state.capabilities.includes(frame.capability)) { current.close(1008); return; }
   if (seen.has(frame.id)) { send({ type: 'response', id: frame.id, ok: false, reason: 'conflict' }); return; }
   if (pending.size >= 8) { send({ type: 'response', id: frame.id, ok: false, reason: 'unavailable' }); return; }
   // Transport replay memory is bounded. Evicted control IDs remain fenced by the
   // service's durable operation journal; session selection itself is idempotent.
   if (!readOnly(frame.input)) { if (seen.size >= 4096) seen.delete(seen.values().next().value); seen.add(frame.id); }
   const task = (async () => {
    let answer;
    try { answer = { type: 'response', id: frame.id, ok: true, result: await service.dispatch(frame.capability, frame.input, frame.id) }; }
    catch { answer = { type: 'response', id: frame.id, ok: false, reason: 'unavailable' }; }
    if (Buffer.byteLength(JSON.stringify(answer)) > 250000 || current.bufferedAmount > 500000) current.close(1009);
    else if (!stopped && current.readyState === 1) current.send(JSON.stringify(answer));
   })().finally(() => pending.delete(task)); pending.add(task);
  });
 }
 connect();
 return { async stop() { stopped = true; unsubscribe(); clearTimeout(retry); clearTimeout(heartbeat); clearTimeout(invalidation); socket?.terminate(); await Promise.allSettled([...pending]); } };
}
