import { validToolCallId } from './history-page.mjs';
import { WebSocket } from 'ws';
import { chatBindings } from './chat-bindings.mjs';
import { createMcpTools, mcpConfigFile } from './mcp-tools.mjs';
import { centralWorkItemsConnector, jsonServers, CENTRAL_FEATURE } from './work-items-central.mjs';
import { readFile, writeFile, mkdir, chmod, lstat, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validDocumentId } from './chat-documents.mjs';
export const INHERIT_CHOICE_MS = 3 * 24 * 60 * 60 * 1000;
const capabilities = ['projects', 'streams', 'messages', 'activity'];
// Read-only data a dashboard may query on a PI host. Adding a tool here is a security decision (docs/DASHBOARD-TOOLS.md).
// Results contain names and flags only: no paths, no message text.
const DASHBOARD_TOOLS = [
 { name: 'list_sessions', kind: 'read', async run({ request, bindings }) {
   const [result, selected] = await Promise.all([request('/api/pi/sessions'), bindings.list()]);
   const sessions = (Array.isArray(result?.sessions) ? result.sessions : []).filter(session => typeof session?.id === 'string' && selected[session.id]?.status === 'active').slice(0, 200)
     .map(session => ({ id: session.id, name: String(session.name ?? '').slice(0, 200), busy: session.busy === true }));
   return { sessions, count: sessions.length };
 } },
];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export async function enrollRelay({ endpoint, code, name, stateFile }) {
 const url = new URL(endpoint);
 if (url.protocol !== 'https:' || url.origin !== endpoint || url.username || url.password) throw Error('Canonical HTTPS relay origin required');
 try { await lstat(stateFile); throw Error('Relay state already exists; reconcile or revoke before enrolling again'); }
 catch (error) { if (error.code !== 'ENOENT') throw error; }
 const response = await fetch(endpoint + '/api/agent-link/v1/enroll', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, agent: name, capabilities }), signal: AbortSignal.timeout(15000) });
 if (!response.ok) throw Error(`Relay enrollment refused (${response.status})`);
 const state = await response.json();
 if (state.protocol !== 1 || state.endpoint !== endpoint || !UUID.test(state.id) || !/^[A-Za-z0-9_-]{43}$/.test(state.token) || !Array.isArray(state.capabilities) || state.capabilities.some(c => !capabilities.includes(c)) || !Number.isSafeInteger(state.expiresAt) || state.expiresAt <= Date.now()) throw Error('Invalid enrollment response');
 await mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
 await writeFile(stateFile, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
 return { id: state.id, endpoint };
}
/** Uses the existing authenticated central AgentLink relay, not a public local port.
 * Only explicit PI routes cross the link. Productive requests are never replayed. */
// What every PI host announces (neutral features; see docs/AGENT-PROTOCOL.md). One list for projects, activity and streams.
const NEUTRAL_FEATURES = ['working-directory-v1', 'directory-create-v1', 'turn-control-v1', 'pi-live-v1', 'work-list-v1', 'work-step-v1', 'session-model-v1', 'reactions-v1', CENTRAL_FEATURE];

export async function startRelayClient({ stateFile, endpoint, adapterOrigin, WebSocketClass = WebSocket, reconnectMs = 2000, mcpTools = createMcpTools(),
 workItemsCentral = centralWorkItemsConnector({ servers: jsonServers(mcpConfigFile()) }) }) {
 const state = JSON.parse(await readFile(stateFile, 'utf8'));
 const url = new URL(endpoint), adapter = new URL(adapterOrigin);
 // The relay, not the legacy local deadline, decides whether the grant is valid.
 if (url.protocol !== 'https:' || url.origin !== endpoint || state.endpoint !== endpoint || !UUID.test(state.id) || !/^[A-Za-z0-9_-]{43}$/.test(state.token) || !Number.isSafeInteger(state.expiresAt) || !Array.isArray(state.capabilities) || state.capabilities.some(c => !capabilities.includes(c))) throw Error('Invalid relay enrollment');
 if (adapter.protocol !== 'http:' || adapter.hostname !== '127.0.0.1' || adapter.pathname !== '/' || adapter.username || adapter.password || adapter.search || adapter.hash) throw Error('Local adapter origin required');
 await chmod(stateFile, 0o600);
 let socket, timer, heartbeat, stopped = false, blocked = false;
 const inFlight = new Set();
 let totalActive = 0;
 const seen = new Set();
 const seenReads = new Set();
 const request = async (route, body) => {
  const response = await fetch(adapterOrigin + route, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', headers: body === undefined ? {} : { origin: adapterOrigin, 'x-hayate-webui': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25000) });
  if (!response.ok) {
   // Only a fixed machine word of the adapter's refusal travels on (never its text): the browser shows its own wording for it.
   let code, why; try { const text = await response.text(); const body = JSON.parse(text.slice(0, 2048)); if (typeof body.code === 'string' && /^[a-z-]{1,32}$/.test(body.code)) code = body.code; if (typeof body.reason === 'string' && /^[a-z-]{1,32}$/.test(body.reason)) why = body.reason; } catch { /* no code */ }
   throw Object.assign(Error('Local PI request refused'), { status: response.status, ...(code ? { code } : {}), ...(why ? { why } : {}) });
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
   size += chunk.byteLength;
   if (size > 230000) throw Error('PI response too large');
   chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
 };
 const bindings = chatBindings(stateFile + '.chats.json');
 // Closing, archiving or removing a chat on the dashboard also ends its PI process on this host (the conversation stays on disk and can be
 // added again). What the chat is doing is aborted. Chats the dashboard never chose
 // (no binding) are never touched.
 let sweeping = false, sweepTimer;
 const closeUnwanted = async () => {
  if (sweeping || stopped) return; sweeping = true;
  try {
   const selected = await bindings.list();
   const result = await request('/api/pi/sessions');
   for (const session of Array.isArray(result?.sessions) ? result.sessions : []) {
    if (session.owner !== 'rpc' || !['closed', 'archived', 'deleted'].includes(selected[session.id]?.status) || !/^[A-Za-z0-9_-]{1,128}$/.test(session.id)) continue;
    try { await request(`/api/pi/sessions/${session.id}/close`, {}); } catch { /* unreachable: the next sweep asks again */ }
   }
  } catch { /* the adapter may be restarting */ } finally { sweeping = false; }
 };
 const scheduleSweep = () => { if (stopped) return; sweepTimer = setTimeout(() => { void closeUnwanted().finally(scheduleSweep); }, 30000); sweepTimer.unref?.(); };
 const firstSweep = setTimeout(() => { void closeUnwanted().finally(scheduleSweep); }, 3000); firstSweep.unref?.();
 const submissions = new Map();
 const idlePath = (streamId, id) => `/api/pi/sessions/${streamId}/idle-submission?id=${encodeURIComponent(id)}`;
 const idleStatus = async (input, submission) => {
  if (submission?.status === 'accepted') return { status: 'accepted' };
  if (submission?.inFlight) return { status: 'unknown' };
  try { return await request(idlePath(input.streamId, input.id)); }
  catch (error) {
   if (error?.status === 404 || error?.status === 405) return { status: 'unknown' }; // Older adapter.
   throw error; // A transient read failure must not overwrite a queued receipt.
  }
 };
 const eventAbort = new AbortController(); let eventRevision = 0, eventTimer, eventRetry, eventRetryDone;
 const invalidate = () => {
  if (eventTimer || stopped) return;
  eventTimer = setTimeout(() => {
   eventTimer = undefined;
   if (socket?.readyState !== 1) return; // A reconnect resynchronizes anyway.
   // Backpressure delays, never loses, the invalidation.
   if (socket.bufferedAmount >= 500000) { invalidate(); return; }
   socket.send(JSON.stringify({ type: 'changed', revision: String(++eventRevision) }));
  }, 100);
 };
 // Streaming deltas (stream-delta-v1) are pushed only after the central relay
 // acknowledged the advertised feature on this socket (`features` frame).
 // Older relays never send it and keep receiving invalidations only.
 let streaming;
 // Advertise stream-delta-v1 in the handshake without touching authentication.
 const BaseSocket = WebSocketClass;
 WebSocketClass = class extends BaseSocket { constructor(target, protocol, options = {}) { super(target, protocol, { ...options, headers: { ...options.headers, 'X-Hayate-Agent-Features': 'stream-delta-v1' } }); } };
 const forward = envelope => {
  if (!streaming || streaming !== socket || socket.readyState !== 1) return false;
  if (!envelope || typeof envelope.session !== 'string' || !Number.isSafeInteger(envelope.seq)) return false;
  const text = JSON.stringify({ type: 'event', envelope });
  // Never drop silently: an undeliverable event becomes an invalidation, and
  // browsers repair it through `changes?since` (no transcript reload).
  if (Buffer.byteLength(text) > 70000 || socket.bufferedAmount >= 500000) return false;
  socket.send(text);
  return true;
 };
 let subscribed = 0;
 const events = (async () => {
  while (!eventAbort.signal.aborted) {
  try {
   const response = await fetch(adapterOrigin + '/api/pi/events', { signal: eventAbort.signal });
   if (!response.ok) throw Error('Event source unavailable');
   // Events emitted while the subscription was down were never seen: every
   // (re)subscription invalidates, so browsers repair via `changes?since`.
   if (subscribed++) invalidate();
   let buffer = '';
   for await (const chunk of response.body) {
    buffer += Buffer.from(chunk).toString('utf8');
    if (buffer.length > 262144) buffer = buffer.slice(-262144);
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
     const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
     if (!frame.startsWith('data:')) continue;
     let value; try { value = JSON.parse(frame.slice(5)); } catch { invalidate(); continue; }
     if (value?.type === 'stream' && forward(value.envelope)) continue;
     // Raw native events are represented by stream envelopes while streaming.
     if (streaming && streaming === socket && value?.sessionId && value?.event) continue;
     invalidate();
    }
   }
  } catch { /* A read subscription may reconnect; mutations never replay. */ }
  if (!eventAbort.signal.aborted) await new Promise(resolve => { eventRetryDone = resolve; eventRetry = setTimeout(resolve, 2000); });
  }
 })();
 const knownChats = new Map();
 const dispatch = async frame => {
  if (!capabilities.includes(frame.capability) || !state.capabilities.includes(frame.capability)) throw Error('Scope refused');
  const input = frame.input;
  // Capability discovery must never launch a native preview runtime.
  const draftFeatures = async () => {
    let features = NEUTRAL_FEATURES;
    try {
      const advertised = await request('/api/pi/capabilities');
      if (Array.isArray(advertised?.features)) features = [...features, ...advertised.features.filter(feature => ['new-chat-model-v1', 'async-chat-create-v1', 'idle-submission-v1', 'voice-turn-v1'].includes(feature))];
    } catch (error) {
      if (error.status !== 404) throw error;
      // Older adapters retain session-model-v1; do not probe by spawning PI.
    }
    return features;
  };
  if (frame.capability === 'projects' && (input.action === 'list' || input.action === 'resolve')) {
    const features = await draftFeatures();
    return input.action === 'list' ? { projects: [], features } : { projectId: null, features };
  }
  if (frame.capability === 'streams' && input.action === 'slash-commands') {
    if (input.projectId != null || input.cwd !== undefined && typeof input.cwd !== 'string') throw Error('Invalid workspace');
    if (input.streamId !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.streamId)) throw Error('Invalid session');
      return request(`/api/pi/sessions/${input.streamId}/slash-commands`);
    }
    return request('/api/pi/slash-commands', input.cwd === undefined ? {} : { cwd: input.cwd });
  }
  if (frame.capability === 'streams' && input.action === 'new-chat-models') {
    if (input.cwd !== undefined && typeof input.cwd !== 'string') throw Error('Invalid workspace');
    return request('/api/pi/new-chat-models', { ...(input.cwd === undefined ? {} : { cwd: input.cwd }), ...(input.async === true ? { async: true } : {}) });
  }
  if (frame.capability === 'streams' && input.action === 'fork-eligibility') {
    if (!/^[A-Za-z0-9_-]+$/.test(input.streamId)) throw Error('Invalid source session');
    // With a message the fork copies only what is written before it: a running turn does not block that.
    return request(`/api/pi/sessions/${input.streamId}/fork${input.entryId === undefined ? '' : '?message=1'}`);
  }
  if (frame.capability === 'streams' && input.action === 'fork') {
    if (!UUID.test(input.idempotencyKey) || !/^[A-Za-z0-9_-]+$/.test(input.streamId)) throw Error('Fork requires source and stable creation identity');
    if (input.entryId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(input.entryId)) throw Error('Invalid message to fork from');
    const ledgerDir = stateFile + '.operations'; await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
    const operation = path.join(ledgerDir, input.idempotencyKey + '.json');
    const fingerprint = JSON.stringify({ action: 'fork', source: input.streamId, ...(input.entryId !== undefined ? { entryId: input.entryId } : {}) });
    // Definite read-only rejection must not poison the durable mutation receipt.
    try { await readFile(operation, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const eligibility = await request(`/api/pi/sessions/${input.streamId}/fork${input.entryId === undefined ? '' : '?message=1'}`);
      if (eligibility?.eligible === false) throw Error(eligibility.reason || 'Session cannot be forked yet');
    }
    try { await writeFile(operation, JSON.stringify({ fingerprint, pending: true }), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = JSON.parse(await readFile(operation, 'utf8'));
      if (prior.fingerprint !== fingerprint || !prior.result) throw Error('Fork outcome unknown; reconcile sessions before retry');
      await bindings.set(prior.result.id, 'active'); return prior.result;
    }
    const created = await request(`/api/pi/sessions/${input.streamId}/fork`, input.entryId !== undefined ? { entryId: input.entryId } : {});
    const result = { ...created, projectId: null };
    await writeFile(operation + '.tmp', JSON.stringify({ fingerprint, result }), { mode: 0o600 }); await rename(operation + '.tmp', operation);
    await bindings.set(result.id, 'active'); return result;
  }
  if (frame.capability === 'streams' && input.action === 'resume') {
    // Continue a SAVED session in a PI process of its own (the composer of a saved chat is locked until then). The answer carries the
    // live id; this chat stays on the dashboard under it. Asking twice returns the same live session.
    if (!/^disk_[A-Za-z0-9_-]+$/.test(input.streamId)) throw Error('Only a saved session can be continued');
    let result;
    try { result = await request(`/api/pi/sessions/${input.streamId}/resume`, { acknowledged: input.acknowledged === true }); }
    catch (error) { if (error?.message === 'Local PI request refused' && error.status === 409 && error.code) return { refused: error.code }; throw error; }
    if (!/^[A-Za-z0-9_-]+$/.test(result?.id ?? '')) throw Error('PI did not continue the session');
    const selected = await bindings.list();
    // The saved chat was on the dashboard: the live one replaces it there, an archived or removed one stays that way.
    if (selected[input.streamId]?.status === 'active') await bindings.set(result.id, 'active');
    return { id: result.id, projectId: null };
  }
  if (frame.capability === 'streams' && input.action === 'create') {
    if (!UUID.test(input.idempotencyKey) || input.projectId != null) throw Error('Choose a standalone PI workspace');
    const ledgerDir = stateFile + '.operations';
    await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
    const operation = path.join(ledgerDir, input.idempotencyKey + '.json');
    const fingerprint = JSON.stringify({ cwd: input.cwd, title: input.title });
    try { await writeFile(operation, JSON.stringify({ fingerprint, pending: true }), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = JSON.parse(await readFile(operation, 'utf8'));
      if (prior.fingerprint !== fingerprint) throw Error('Creation outcome unknown; reconcile sessions before retry');
      if (prior.result) { await bindings.set(prior.result.id, 'active'); return prior.result; }
      // Unfinished earlier attempt: the adapter answers the same key with the same session (or starts one).
    }
    const created = await request('/api/pi/sessions', { cwd: input.cwd, idempotencyKey: input.idempotencyKey, ...(input.async === true ? { async: true } : {}) });
    if (created.status && created.status !== 'ready') return { status: created.status, ...(created.code ? { code: created.code } : {}), retryAfterMs: created.retryAfterMs ?? 500 };
    const result = { id: created.id, title: input.title ?? 'PI conversation', projectId: null };
    // Parallel status callers may observe readiness together. Each publishes
    // the same receipt through its own temporary file, never races one .tmp.
    const temporary = operation + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ fingerprint, result }), { mode: 0o600 });
    await rename(temporary, operation);
    await bindings.set(created.id, 'active');
    return result;
  }
  if (frame.capability === 'streams' && input.action === 'list') {
    const result = await request('/api/pi/sessions');
    const selected = await bindings.list();
    // A chat is chosen under the id it had when it was live (the native session id). Once its PI process is gone (gateway restart, crash)
    // the same session is listed as a SAVED one under another id: it keeps the choice of the native id, so it stays on the dashboard
    // (read-only, with "Continue here") instead of vanishing. A choice made for the saved id itself wins.
    // Only for a session that ended RECENTLY: an old choice for the native id must not bring back every long-finished session (it stays
    // reachable through "Select PI sessions…", which chooses the saved id itself).
    // A broker from a previous boot is known to have stopped, even if its chat had been idle for days.
    const recent = session => session.fromPreviousBoot === true || Date.now() - Math.max(session.releasedAt ?? 0, session.updatedAt ?? session.mtime ?? 0) <= INHERIT_CHOICE_MS;
    const chosen = session => selected[session.id] ?? (session.nativeId ?? session.native ? (session.owner === 'disk' && !recent(session) ? undefined : selected[session.nativeId ?? session.native]) : undefined);
    for (const session of result.sessions) knownChats.set(session.id, { id: session.id, ...(session.command ? { command:session.command } : {}), projectId: null, title: session.name, readOnly: session.owner === 'disk' || session.readOnly === true, features: session.features ?? [], cwd: session.cwd, ...(session.nativeId ? { native: session.nativeId } : {}) });
    for (const session of result.sessions) if (chosen(session)?.status !== 'active') knownChats.delete(session.id);
    for (const id of [...knownChats.keys()]) if (!result.sessions.some(session => session.id === id) && selected[id]?.status !== 'active') knownChats.delete(id);
    const connected = new Set(result.sessions.map(session => session.id));
    // A saved session that a PI process has opened now is listed ONCE, as the live one (its saved entry is no second chat).
    const savedNatives = new Set(result.sessions.filter(session => session.owner === 'disk' && chosen(session)?.status === 'active').map(session => session.nativeId));
    for (const [id, session] of knownChats) {
      if (session.native && connected.has(session.native)) knownChats.delete(id);
      // A formerly live chat is now represented by its saved entry. Keeping
      // BOTH creates a writable-looking ghost whose every read/send gets 409.
      if (!connected.has(id) && savedNatives.has(id)) knownChats.delete(id);
    }
    return { streams: [...knownChats.values()].filter(session => chosen(session)?.status === 'active').map(({ native, ...session }) => ({ ...session, ...(native && session.readOnly ? {previousStreamId:native}:{}), unavailable: !connected.has(session.id) })), features: [...await draftFeatures(), 'standalone-chats', 'idempotent-stream-create', 'pi-chat-bindings', 'chat-fork-v1', 'fork-eligibility-v1', 'fork-from-message-v1', 'timeline-outline-v1', 'resume-saved-v1'] };
  }
  if (frame.capability === 'messages' && input.action === 'pi-chats') {
    if (input.operation === 'list') { const result = await request('/api/pi/sessions'); const selected = await bindings.list(); return { sessions: result.sessions.map(session => ({ ...session, chatStatus: selected[session.id]?.status ?? 'unselected' })) }; }
    if (input.operation === 'preview' && /^[A-Za-z0-9_-]+$/.test(input.sessionId)) {
      const result = await request(`/api/pi/sessions/${input.sessionId}?view=remote`);
      return { messages: result.messages.filter(message => ['user', 'assistant'].includes(message.role) && message.text).slice(-3).map(message => ({ role: message.role, text: message.text.slice(0, 350) })) };
    }
    if (input.operation === 'rename' && /^[A-Za-z0-9_-]+$/.test(input.sessionId)) return request(`/api/pi/sessions/${input.sessionId}/rename`, { name: input.name });
    if (input.operation === 'set') {
      const result = await request('/api/pi/sessions');
      if (!result.sessions.some(session => session.id === input.sessionId)) throw Error('Unknown PI session');
      await bindings.set(input.sessionId, input.status);
      if (input.status !== 'active') void closeUnwanted();
      return { updated: true };
    }
    throw Error('Invalid chat binding operation');
  }
  if (frame.capability === 'messages' && input.action === 'read' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) {
    const result = await request(`/api/pi/sessions/${input.streamId}?view=remote${input.before ? '&before=' + encodeURIComponent(input.before) : ''}`);
    // Do not transmit a long live answer twice in the same bounded relay frame.
    const { liveText, liveThinking, liveTools, ...page } = result;
    return { ...page, id: input.streamId, title: 'PI conversation', activity: result.busy || liveText ? { text: liveText, thinking: liveThinking, executions: liveTools, tools: {} } : null };
  }
  if (frame.capability === 'messages' && input.action === 'outline' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) return request(`/api/pi/sessions/${input.streamId}/outline`);
  if (frame.capability === 'messages' && input.action === 'work' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) return request(`/api/pi/sessions/${input.streamId}/work`);
  if (frame.capability === 'messages' && input.action === 'work-step' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && validToolCallId(input.callId)) return request(`/api/pi/sessions/${input.streamId}/step?call=${encodeURIComponent(input.callId)}`);
  // Model and reasoning of one chat (`session-model-v1`): `models` is a read, `model` a command with only the two known fields.
  if (frame.capability === 'messages' && input.action === 'models' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) return request(`/api/pi/sessions/${input.streamId}/models`);
  if (frame.capability === 'messages' && input.action === 'model' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) {
    const text = value => value === undefined || typeof value === 'string' && value.length <= 200;
    if (Object.keys(input).some(key => !['action', 'streamId', 'model', 'thinking'].includes(key)) || !text(input.model) || !text(input.thinking) || input.model === undefined && input.thinking === undefined) throw Error('Unsupported PI capability');
    return request(`/api/pi/sessions/${input.streamId}/model`, { ...(input.model !== undefined ? { model: input.model } : {}), ...(input.thinking !== undefined ? { thinking: input.thinking } : {}) });
  }
  // Emoji reaction on one message (`reactions-v1`): only the known fields, same as every Hayate agent.
  if (frame.capability === 'messages' && input.action === 'react' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) {
    if (Object.keys(input).some(key => !['action', 'streamId', 'messageId', 'emoji', 'remove'].includes(key)) || typeof input.messageId !== 'string' || input.messageId.length > 128 || typeof input.emoji !== 'string' || input.emoji.length > 16 || input.remove !== undefined && typeof input.remove !== 'boolean') throw Error('Unsupported PI capability');
    return request(`/api/pi/sessions/${input.streamId}/react`, { messageId: input.messageId, emoji: input.emoji, ...(input.remove === true ? { remove: true } : {}) });
  }
  if (frame.capability === 'messages' && input.action === 'around' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && typeof input.messageId === 'string' && input.messageId.length <= 128) {
    if (input.textOffset !== undefined && (!Number.isSafeInteger(input.textOffset) || input.textOffset < 0)) throw Error('Invalid text offset');
    const result = await request(`/api/pi/sessions/${input.streamId}/around?message=${encodeURIComponent(input.messageId)}${input.textOffset === undefined ? '' : '&textOffset=' + input.textOffset}`);
    return { ...result, id: input.streamId };
  }
  if (frame.capability === 'messages' && input.action === 'changes' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && Number.isSafeInteger(input.since) && input.since >= 0) {
    return request(`/api/pi/sessions/${input.streamId}/changes?since=${input.since}${typeof input.epoch === 'string' && input.epoch.length <= 64 ? '&epoch=' + encodeURIComponent(input.epoch) : ''}`);
  }
  if (frame.capability === 'messages' && input.action === 'document-read' && typeof input.streamId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(input.streamId) && validDocumentId(input.snapshotId) && Number.isSafeInteger(input.offset) && input.offset >= 0) {
    return request(`/api/pi/sessions/${input.streamId}/document?id=${input.snapshotId}&offset=${input.offset}`);
  }
  if (frame.capability === 'messages' && input.action === 'image-read' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && typeof input.messageId === 'string' && input.messageId.length <= 128 && Number.isSafeInteger(input.index) && Number.isSafeInteger(input.offset ?? 0)) {
    return request(`/api/pi/sessions/${input.streamId}/image?message=${encodeURIComponent(input.messageId)}&index=${input.index}&offset=${input.offset ?? 0}`);
  }
  if (frame.capability === 'messages' && input.action === 'submission-status' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && UUID.test(input.id)) {
    if (input.voice === true) {
      if (input.runId !== input.id || (await bindings.list())[input.streamId]?.status !== 'active') return { status: 'unavailable' };
      return request(`/api/pi/sessions/${input.streamId}/voice-turn?id=${encodeURIComponent(input.id)}`);
    }
    const submission = submissions.get(input.streamId + ':' + input.id);
    if (submission?.idle || (!submission && input.mode === 'idle')) return idleStatus(input, submission);
    return { status: submission?.status ?? 'unknown' };
  }
  if (frame.capability === 'messages' && input.action === 'media-chunk' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) {
    return request(`/api/pi/sessions/${input.streamId}/media`, input.chunk);
  }
  if (frame.capability === 'messages' && input.action === 'send' && /^[A-Za-z0-9_-]+$/.test(input.streamId) && UUID.test(input.id)) {
    if (input.responseStyle !== undefined) {
      if (input.responseStyle !== 'voice-brief' || input.mode !== undefined || input.attachments?.length || input.replyTo !== undefined || input.controlRef !== undefined || (await bindings.list())[input.streamId]?.status !== 'active') throw Error('Invalid Voice turn');
      return request(`/api/pi/sessions/${input.streamId}/voice-turn`, { id: input.id, text: input.text });
    }
    const key = input.streamId + ':' + input.id;
    const fingerprint = JSON.stringify({ text: input.text, mode: input.mode ?? null, attachments: input.attachments ?? [] });
    const idle = input.mode === 'idle' && !/^\s*\/(?:reload|compact)(?:\s|$)/.test(input.text ?? '');
    const previous = submissions.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw Error('Message identity conflict');
      if (previous.inFlight || !previous.idle || (await idleStatus(input, previous)).status !== 'rejected' || submissions.get(key) !== previous) throw Error('Already submitted; reconcile history before retry');
    }
    if (!previous && submissions.size >= 4096) throw Error('Submission ledger full; reconcile before restarting bridge');
    const submission = { status: 'unknown', fingerprint, idle, inFlight: true }; submissions.set(key, submission);
    let result;
    // PI said the message never reached its session (rejected, busy, gone): the attempt is NOT unknown, so the same message can be sent again
    // (otherwise every retry would be answered "already submitted" and the operator could never get it through).
    try { result = await request(`/api/pi/sessions/${input.streamId}/prompt`, { text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.mode ? { mode: input.mode } : {}), ...(idle ? { submissionId: input.id } : {}) }); }
    catch (error) {
      // Not an error of the relay: the answer names the reason and the browser shows it; the draft stays and can be sent again.
      if (error?.code === 'not-delivered') { submissions.delete(key); return { refused: error.why ?? 'rejected' }; }
      throw error;
    } finally { submission.inFlight = false; }
    if (result?.queued !== true) submission.status = 'accepted';
    return result;
  }
  // Dashboard tools (docs/DASHBOARD-TOOLS.md): list_sessions plus the MCP servers configured for PI on this host
  // (mcp.json), by default. Same names, read/write marks and limits as every Hayate agent (pi-adapter/mcp-tools.mjs).
  if (frame.capability === 'messages' && input.action === 'dashboard-tools') {
    if (typeof input.streamId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input.streamId)) throw Error('Dashboard tools need a conversation');
    if (input.op === 'list') return { tools: [...DASHBOARD_TOOLS.map(({ name, kind }) => ({ name, kind })), ...(await mcpTools.list()).map(({ name, kind, description }) => ({ name, kind, ...(description ? { description } : {}) }))] };
    if (input.op !== 'call' || typeof input.tool !== 'string') throw Error('Unknown dashboard tool');
    const builtin = DASHBOARD_TOOLS.find(entry => entry.name === input.tool);
    if (builtin) return { result: await builtin.run({ request, bindings }) };
    return { result: await mcpTools.call(input.tool, input.args ?? {}, { readOnly: input.readOnly === true }) };
  }
  // Central Work Items of the dashboard's WebUI: redeem its enrollment code and add its MCP server to mcp.json (work-items-central.mjs).
  if (frame.capability === 'messages' && input.action === 'work-items-central') return workItemsCentral(input);
  if (frame.capability === 'activity' && input.action === 'list') return { streams: [], features: NEUTRAL_FEATURES };
  // Neutral protocol (dashboard side): folders and stopping, translated to PI's own routes.
  if (frame.capability === 'streams' && input.action === 'directories') {
    // The path is URL-encoded below, so spaces and # in folder names are safe; control characters are not.
    if (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 1024 || /[\u0000-\u001f\u007f]/.test(input.path))) throw Error('PI route refused');
    return request('/api/pi/dirs' + (input.path ? '?path=' + encodeURIComponent(input.path) : ''));
  }
  // New folder (neutral feature `directory-create-v1`): a plain name inside a listed folder; the gateway checks the roots again.
  if (frame.capability === 'streams' && input.action === 'make-directory') {
    if (typeof input.path !== 'string' || input.path.length > 1024 || typeof input.name !== 'string' || input.name.length > 128) throw Error('PI route refused');
    // A refusal is an ANSWER the dialog can show (name taken, not allowed), not a broken connection.
    try { return await request('/api/pi/dirs', { path: input.path, name: input.name }); }
    catch (error) { if (error?.message === 'Local PI request refused') return { error: error.status === 409 ? 'exists' : error.status === 403 || error.status === 404 ? 'not-allowed' : 'invalid-name' }; throw error; }
  }
  if (frame.capability === 'messages' && input.action === 'stop' && /^[A-Za-z0-9_-]+$/.test(input.streamId)) return request(`/api/pi/sessions/${input.streamId}/abort`, {});
  if (frame.capability !== 'messages' || input.action !== 'pi') throw Error('Unsupported PI capability');
  const route = input.route;
  const dirs = typeof route === 'string' && /^\/api\/pi\/dirs(?:\?path=[^#\s]{1,1024})?$/.test(route) && input.body === undefined;
  if (!dirs && (typeof route !== 'string' || !/^\/api\/pi\/sessions(?:\/[A-Za-z0-9_-]+(?:\/(?:prompt|abort|dialog|release))?)?$/.test(route))) throw Error('PI route refused');
  if (input.body !== undefined && (!input.body || typeof input.body !== 'object' || Array.isArray(input.body))) throw Error('PI JSON body required');
  const snapshot = input.body === undefined && /^\/api\/pi\/sessions\/[A-Za-z0-9_-]+$/.test(route);
  return request(route + (snapshot ? '?view=remote' : ''), input.body);
 };
 const connect = () => {
  if (stopped || blocked) return;
  socket = new WebSocketClass(endpoint.replace(/^https:/, 'wss:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', { headers: { Authorization: 'Bearer ' + state.token, 'X-Hayate-Agent-ID': state.id }, handshakeTimeout: 10000, maxPayload: 262144, perMessageDeflate: false, followRedirects: false });
  const current = socket;
  const alive = () => { clearTimeout(heartbeat); heartbeat = setTimeout(() => current.terminate(), 90000); };
  current.on('open', alive); current.on('ping', alive); current.on('error', () => {});
  current.on('unexpected-response', (_req, res) => { res.resume(); if ([401, 403].includes(res.statusCode)) blocked = true; current.terminate(); });
  current.on('close', code => { clearTimeout(heartbeat); if (code === 4003) blocked = true; if (!stopped && !blocked) timer = setTimeout(connect, reconnectMs); });
  current.on('message', (bytes, binary) => {
   let frame;
   try { frame = JSON.parse(bytes.toString()); } catch { current.close(1008, 'Invalid request'); return; }
   if (!binary && frame?.type === 'features' && Array.isArray(frame.features)) { if (frame.features.includes('stream-delta-v1')) streaming = current; return; }
   try { if (binary || !UUID.test(frame.id) || frame.type !== 'request' || !frame.input || typeof frame.input !== 'object' || seen.has(frame.id) || seenReads.has(frame.id)) throw Error(); }
   catch { current.close(1008, 'Invalid request'); return; }
   const readOnly = ['list', 'read', 'resolve', 'submission-status', 'fork-eligibility', 'changes', 'image-read', 'document-read', 'outline', 'around', 'work', 'work-step', 'models', 'directories', 'new-chat-models', 'slash-commands'].includes(frame.input.action) || frame.input.action === 'create' && frame.input.async === true || frame.input.action === 'pi-chats' && ['list', 'preview'].includes(frame.input.operation) || frame.input.action === 'pi' && frame.input.body === undefined
    // Dashboards poll: listing tools and calling a read tool must not fill the (non-evicting) mutation ledger.
    || frame.input.action === 'dashboard-tools' && (frame.input.op === 'list' || frame.input.op === 'call' && (DASHBOARD_TOOLS.some(tool => tool.name === frame.input.tool && tool.kind === 'read') || frame.input.readOnly === true));
   if (readOnly) {
    if (seenReads.size >= 4096) seenReads.delete(seenReads.values().next().value);
    seenReads.add(frame.id);
   } else {
    if (seen.size >= 4096) { current.close(1008, 'Mutation replay ledger full; reconcile before restarting'); return; }
    seen.add(frame.id);
   }
   // Capacity is not a malformed frame. Refuse this admitted request only;
   // closing the socket also aborts unrelated readers in other browser tabs.
   if (totalActive >= 8) {
    console.error('PI relay: request capacity reached; connection retained');
    if (!stopped && current.readyState === 1) current.send(JSON.stringify({ type: 'response', id: frame.id, ok: false }), () => {});
    return;
   }
   totalActive++;
   const work = (async () => {
    let response;
    try { response = { type: 'response', id: frame.id, ok: true, result: await dispatch(frame) }; }
    catch (error) {
      const category = error?.message === 'PI response too large' ? 'response-size' : error?.message === 'Local PI request refused' ? 'adapter-refused' : error?.name === 'TimeoutError' ? 'timeout' : 'dispatch-failed';
      console.error('PI relay request failed:', category, error?.status ?? '');
      // The reason travels with the refusal (a fixed word, never the message): "not found" is not "older connector".
      const reason = category === 'adapter-refused' ? (error.code === 'limit' ? 'limit' : { 400: 'invalid', 403: 'forbidden', 404: 'not-found', 409: 'conflict', 413: 'too-large', 502: 'unavailable', 503: 'unavailable', 504: 'timeout' }[error.status] ?? 'unavailable') : category === 'response-size' ? 'too-large' : category === 'timeout' ? 'timeout' : 'unavailable';
      response = { type: 'response', id: frame.id, ok: false, reason };
    }
    const text = JSON.stringify(response);
    // A single oversized read must not disconnect every chat on this host.
    if (!stopped && current.readyState === 1) {
      if (current.bufferedAmount > 500000) {
        console.error('PI relay: response backpressure; connection retained, request outcome may be unknown');
      } else if (Buffer.byteLength(text) > 250000) {
        current.send(JSON.stringify({ type: 'response', id: frame.id, ok: false, reason: 'too-large' }), () => {});
      } else current.send(text, () => {});
    }
   })().finally(() => { totalActive--; inFlight.delete(work); });
   inFlight.add(work);
  });
 };
 connect();
 return { async stop() { stopped = true; clearTimeout(firstSweep); clearTimeout(sweepTimer); await mcpTools.stop(); eventAbort.abort(); clearTimeout(eventRetry); eventRetryDone?.(); clearTimeout(eventTimer); clearTimeout(timer); clearTimeout(heartbeat); socket?.terminate(); await Promise.allSettled([...inFlight, events]); } };
}
