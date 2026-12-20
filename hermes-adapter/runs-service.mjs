import path from 'node:path';
import { privateDirectory, privateRead, atomicWrite, connectorState, operationJournal, UUID, ID } from './state.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { createProjection, hasOpenTodos, message } from './projection.mjs';
import { noMcpTools } from './mcp-config.mjs';
import { createRunEventProjection } from './run-events.mjs';
import { createReactions } from './reactions.mjs';
import { WEBUI_GUIDE } from './openui.mjs';
import { messageDigest, runMessageId, nativeRunMessageStatus } from './run-message-status.mjs';

// Legacy runs have exact run-scoped steer/stop and approval but NO canonical follow-up/clarify.
export const RUN_FEATURES = ['message-receipts-v1', 'submission-status-display-v1', 'idle-delivery-unsupported-v1', 'standalone-chats', 'idempotent-stream-create', 'rename-streams', 'reactions-v1', 'session-bindings-v1', 'dialog-answer-v1', 'run-control-v1', 'work-list-v1', 'work-step-v1', 'voice-turn-v1'];
const VOICE_BRIEF = 'For this turn, reply in the user’s language with at most two short plain-text sentences and 35 words. Put necessary details in the visible chat. Do not speak or reveal hidden context, reasoning or credentials. Do not claim unverified success.';
const terminal = status => ['completed', 'failed', 'cancelled', 'interrupted', 'unknown', 'abandoned'].includes(status);
const runID = id => /^run_[a-f0-9]{32}$/.test(id ?? '');
const refuse = () => { throw Error('Native run operation unavailable; no work resubmitted'); };
const bound = value => { if (Buffer.byteLength(JSON.stringify(value)) > 220000) throw Error('Native presentation exceeds budget'); return value; };

/** Existing gateway native session/run surface. No new Hermes runtime or legacy TUI process. */
export async function createRunsService({ api, directory, sharedSessions = [], nativeUrl, mcpTools = noMcpTools }) {
 await privateDirectory(directory);
 const capabilities = await api.json('GET', '/v1/capabilities');
 const flags = capabilities.features ?? {};
 if (!flags.runs_idempotency?.durable || !['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'run_steer', 'run_approval_response', 'session_resources'].every(key => flags[key])) throw Error('Native runs capability contract unavailable');
 const bindings = await connectorState(directory); await bindings.profile('native-runs:' + nativeUrl);
 const journal = await operationJournal(directory), file = path.join(directory, 'native-runs.json');
 let stored;
 try { stored = await privateRead(file); } catch (error) { if (error.code !== 'ENOENT') throw error; stored = { version: 1, sessions: {} }; }
 if (stored.version !== 1 || !stored.sessions || typeof stored.sessions !== 'object' || Array.isArray(stored.sessions) || Object.keys(stored.sessions).length > 200) throw Error('Invalid native run state');
 const shared = new Set(sharedSessions); if ([...shared].some(id => !ID.test(id))) throw Error('Invalid shared native session');
 const log = createEventLog(), projection = createProjection(log), observers = new Map(), locks = new Map(); let stopped = false, writes = Promise.resolve();
 const save = fn => { const task = writes.then(async () => { const next = structuredClone(stored); const result = fn(next); await atomicWrite(file, next); stored = next; return result; }); writes = task.catch(() => {}); return task; };
 const exclusive = (id, fn) => { const task = (locks.get(id) ?? Promise.resolve()).then(fn); const tail = task.catch(() => {}); locks.set(id, tail); void tail.then(() => { if (locks.get(id) === tail) locks.delete(id); }); return task; };
 const authorized = id => ID.test(id ?? '') && (shared.has(id) || Object.hasOwn(stored.sessions, id));
 const selected = id => authorized(id) && bindings.sessions[id]?.status === 'active';
 const route = id => '/api/sessions/' + id;
 const local = id => stored.sessions[id];
 const readSession = async id => { if (!authorized(id)) refuse(); const row = (await api.json('GET', route(id))).session; if (row?.id !== id) refuse(); return row; };
 function observe(id, runId, title) {
  if (observers.has(id) || stopped) return;
  const abort = new AbortController(); const translator = createRunEventProjection({ projection, sessionId: id, runId, title });
  const item = { abort, runId }; observers.set(id, item);
  item.task = api.events(runId, event => translator.ingest(event), abort.signal).catch(() => {
   if (!stopped && !abort.signal.aborted) { projection.disconnect(id); item.failed = true; }
  }).finally(() => { item.done = true; });
 }
 async function status(id) {
  const row = local(id); if (!row?.runId) return row;
  if (!runID(row.runId)) refuse();
  const current = await api.json('GET', '/v1/runs/' + row.runId);
  if (current.run_id !== row.runId || current.session_id && current.session_id !== id) refuse();
  // Read-only reconciliation is safe; never submit work because a run is unknown.
  const value = projection.get(id);
  value.snapshot.running = !terminal(current.status);
  if (terminal(current.status)) value.outcome = current.status;
  return { ...row, status: current.status, approval: current.approval, userRowId: current.user_row_id ?? row.messageReceipt?.nativeRowId, partial: current.partial === true, nativeCompleted: current.completed };
 }
 // Native run SSE need not emit a start or a transcript-row event. Poll only
 // observed, nonterminal runs so the browser's stream can refresh the exact
 // submission even before the first model token (or when SSE was lost).
 let statusPoll;
 const statusTimer = setInterval(() => {
  if (stopped || statusPoll) return;
  statusPoll = (async () => {
   const pending = [...observers].filter(([id, item]) => selected(id) && !item.statusSettled);
   for (let i = 0; i < pending.length && !stopped; i += 4) {
    await Promise.allSettled(pending.slice(i, i + 4).map(async ([id, item]) => {
     const current = await status(id);
     if (stopped || observers.get(id) !== item || current?.runId !== item.runId) return;
     const signature = JSON.stringify([runStatus(id, current), current.userRowId]);
     if (item.statusSignature !== signature) log.append(id, 'history.reset', {});
     item.statusSignature = signature;
     item.statusSettled = terminal(current.status);
    }));
   }
  })().finally(() => { statusPoll = undefined; });
 }, 1500);
 statusTimer.unref();
 async function history(id, before) {
  if (before !== undefined && !/^\d{1,7}$/.test(before)) refuse();
  const result = await api.json('GET', route(id) + '/messages?order=latest&limit=40&offset=' + (before ?? '0'));
  const messages = (result.data ?? []).map(message).filter(Boolean);
  while (Buffer.byteLength(JSON.stringify(messages)) > 100000) { const largest = messages.reduce((a, b) => a.text.length > b.text.length ? a : b); largest.text = largest.text.slice(0, Math.floor(largest.text.length / 2)); largest.truncated = true; }
  return { messages, ...((result.data ?? []).length === 40 ? { before: String(Number(before ?? 0) + 40) } : {}) };
 }
 async function messageStatuses(id, current, page, before) {
  const messages = page.messages;
  if (current?.messageReceipt && before === undefined) {
   const receipt = current.messageReceipt;
   const target = runMessageId(receipt, messages, { nativeRow: current.userRowId, terminal: terminal(current.status), more: page.before !== undefined });
   const next = runStatus(id, current);
   if (target && next && (local(id)?.messageStatuses?.[target] !== next || receipt.messageId !== target)) {
    await save(state => {
     const row = state.sessions[id];
     if (row.runId !== current.runId || row.messageReceipt?.id !== receipt.id) return;
     row.messageReceipt.messageId = target;
     if (terminal(current.status)) row.messageReceipt.terminalStatus = next;
     row.messageStatuses = Object.fromEntries([...Object.entries(row.messageStatuses ?? {}).filter(([key]) => key !== target), [target, next]].slice(-256));
    });
   }
  }
  const statuses = local(id)?.messageStatuses;
  return messages.map(row => row.role === 'user' ? { ...row, deliveryStatus: statuses?.[row.id] ?? 'accepted' } : row);
 }
 function runStatus(id, current) {
  if (current.status === 'completed' && (current.partial || current.nativeCompleted === false || hasOpenTodos(projection.get(id).todo) || current.messageReceipt?.terminalStatus === 'incomplete')) return 'incomplete';
  return nativeRunMessageStatus(current.status);
 }
 const reactions = await createReactions({ directory, log, journal,
  writable: id => selected(id) && !!local(id), page: history,
  ready: async id => { const current = await status(id); if (current?.uncertain || current?.runId && !['completed', 'failed', 'cancelled', 'interrupted'].includes(current.status)) refuse(); },
  wake: (id, text, key) => dispatch('messages', { action: 'send', streamId: id, text, id: key }, key),
 });
 async function list() {
  const ids = [...new Set([...shared, ...Object.keys(stored.sessions)])].slice(0, 200); const sessions = [];
  // Never export whole profile inventory or run unknown active-history sessions.
  for (const id of ids) {
   try { const row = await readSession(id), current = await status(id); sessions.push({ id, name: String(row.title ?? 'Hermes session').slice(0, 300), canRename: !!local(id), chatStatus: bindings.sessions[id]?.status ?? 'unselected', busy: !!current?.runId && !terminal(current.status), owner: 'gateway' }); }
   catch { /* Missing/unavailable sessions stay in persisted bindings, not recreated. */ }
  }
  return sessions;
 }
 async function rename(id, title, operationId) {
  // Imported/shared history remains read-only. Only connector-owned sessions
  // may have native metadata changed, never by submitting a prompt.
  if (!authorized(id) || !local(id) || !UUID.test(operationId ?? '') || typeof title !== 'string' || !title.trim() || title.trim().length > 300 || /[\u0000-\u001f\u007f]/.test(title)) refuse();
  title = title.trim();
  return exclusive(id, () => journal.run(operationId, { action: 'native-rename', id, title }, async () => {
   const result = await api.json('PATCH', route(id), { title });
   if (result.session?.id !== id || result.session.title !== title) refuse();
   await save(next => { next.sessions[id].title = title; });
   const value = projection.get(id);
   value.snapshot.info = { ...value.snapshot.info, title };
   log.append(id, 'history.reset', {});
   return { renamed: true, name: title, title };
  }));
 }
 function approvalDialog(current) {
  const prompt = current?.approval;
  if (!prompt || typeof prompt.request_id !== 'string' || prompt.request_id.length > 256) return [];
  const choices = (prompt.choices ?? []).filter(choice => ['once', 'deny', 'session', 'always'].includes(choice));
  return choices.length ? [{ id: prompt.request_id, generation: current.runId, kind: 'approval', title: 'Hermes run approval', message: String(prompt.command ?? prompt.description ?? '').slice(0, 4000), method: 'select', options: choices }] : [];
 }
 async function dispatch(capability, input, operationId) {
  if (stopped || !input || typeof input !== 'object' || Array.isArray(input)) refuse();
  if (capability === 'projects' && ['list', 'resolve'].includes(input.action)) return input.action === 'list' ? { projects: [], features: RUN_FEATURES } : { projectId: null, features: RUN_FEATURES };
  if (capability === 'streams') {
   if (input.action === 'list') return { streams: (await list()).filter(row => selected(row.id)).map(row => ({ id: row.id, title: row.name, projectId: null, canRename: row.canRename })), features: RUN_FEATURES };
   if (input.action === 'rename') { if (!selected(input.streamId)) refuse(); return rename(input.streamId, input.title, operationId); }
   if (input.action === 'create') {
    if (!UUID.test(input.idempotencyKey ?? '') || input.projectId != null || input.cwd !== undefined) refuse();
    const id = 'hayate_' + input.idempotencyKey.replaceAll('-', '');
    return exclusive(id, async () => {
     const receipt = await journal.run(input.idempotencyKey, { action: 'create-native', title: input.title ?? null }, async () => {
      if (Object.keys(stored.sessions).length >= 200) refuse();
      const title = String(input.title ?? 'Hermes WebUI').slice(0, 200);
      // Creation uses a stable native session ID, but lost ACKs are still fenced (no adoption guessing).
      const created = await api.json('POST', '/api/sessions', { id, title });
      if (created.session?.id !== id) refuse();
      await save(next => { next.sessions[id] = { title, status: 'idle' }; });
      return { id, title, projectId: null };
     });
     await bindings.select(id, 'active'); return receipt;
    });
   }
  }
  if (capability === 'activity' && input.action === 'list') return { streams: [], features: RUN_FEATURES };
  if (capability !== 'messages') refuse();
  if (input.action === 'sessions') {
   if (input.operation === 'list') return { sessions: await list() };
   if (!authorized(input.sessionId)) refuse();
   if (input.operation === 'preview') return { messages: (await history(input.sessionId)).messages.slice(-3).map(row => reactions.overlay(input.sessionId, row)) };
   if (input.operation === 'rename') return rename(input.sessionId, input.name, operationId);
   if (input.operation === 'set') { await bindings.select(input.sessionId, input.status); return { updated: true }; }
   refuse();
  }
  const id = input.streamId; if (!selected(id)) refuse();
  if (input.action === 'react') return reactions.react(id, input, operationId);
  if (input.action === 'changes') { if (!Number.isSafeInteger(input.since) || input.since < 0) refuse(); return log.since(id, input.since, { epoch: input.epoch }); }
  if (input.action === 'dashboard-tools') {
   if (input.op === 'list') return { tools: (await mcpTools.list()).map(({ name, kind, description }) => ({ name, kind, ...(description ? { description } : {}) })) };
   if (input.op !== 'call' || typeof input.tool !== 'string') refuse();
   return { result: await mcpTools.call(input.tool, input.args ?? {}, { readOnly: input.readOnly === true }) };
  }
  if (input.action === 'read' || input.action === 'work') {
   const row = await readSession(id), current = await status(id);
   if (current?.runId) observe(id, current.runId, row.title);
   else if (!projection.get(id).snapshot.info) projection.snapshot(id, { running: false, info: { title: row.title, model: row.model } });
   if (input.action === 'work') {
    const result = projection.work(id);
    if (!local(id)) result.records[0].runtime = 'Read-only native history · no live execution observation';
    return result;
   }
   const stream = log.head(id), value = projection.get(id), liveText = value.liveText, liveThinking = value.thinking;
   const page = await history(id, input.before);
   page.messages = (await messageStatuses(id, current, page, input.before)).map(row => reactions.overlay(id, row));
   // Without a native row receipt (e.g. failure before the prompt reached
   // SQLite), keep only this browser's original bubble and status via the
   // correlated submission ID. Do not fabricate a transcript row.
   const receipt = current?.messageReceipt;
   const statusNow = current && runStatus(id, current);
   if (statusNow && receipt && input.before === undefined) {
    const storedRow = local(id), messageId = storedRow?.runId === current.runId && storedRow.messageReceipt?.id === receipt.id ? storedRow.messageReceipt.messageId : undefined;
    page.submissionStatuses = [{ id: receipt.id, status: statusNow, ...(messageId ? { messageId } : {}) }];
   }
   if (input.before === undefined && current?.steerIds?.length) {
    page.submissionStatuses ??= [];
    for (const id of current.steerIds) page.submissionStatuses.push({ id, status: terminal(current.status) ? 'unknown' : 'steer-queued' });
   }
   const uncertain = current?.uncertain === true || ['unknown', 'abandoned'].includes(current?.status);
   return { id, title: row.title ?? 'Hermes session', projectId: null, ...page, stream,
    readOnly: !local(id) || uncertain, voiceAvailable: !!local(id) && !uncertain,
    stale: observers.get(id)?.failed === true && !terminal(current?.status), busy: !!current?.runId && !terminal(current.status), busyUnknown: uncertain || current?.status === 'unknown',
    liveText, liveThinking, controlRef: current?.runId, dialogs: approvalDialog(current), activity: null };
  }
  if (input.action === 'work-step') return projection.step(id, input.callId);
  if (input.action === 'submission-status') {
   const entry = await journal.lookup(input.id); const intent = entry && JSON.parse(entry.fingerprint);
   if (input.voice === true) {
    const current = await status(id);
    if (!local(id) || !current || current.uncertain || !runID(input.runId) || current.runId !== input.runId
      || current.messageReceipt?.id !== input.id || current.messageReceipt?.voice !== true) return { status: 'unavailable' };
    if (approvalDialog(current).length) return { status: 'approval' };
    if (!terminal(current.status)) return { status: 'pending' };
    const observed = observers.get(id), value = projection.get(id);
    if (runStatus(id, current) !== 'completed' || observed?.runId !== input.runId || observed.failed || observed.done && !value.voiceFinal) return { status: 'unavailable' };
    if (!value.voiceFinal) return { status: 'pending' };
    // Native run completion is scoped by the explicit run ID and uninterrupted SSE.
    // Also require the same final output to be uniquely present after the exact
    // (or independently reconciled) prompt in the visible transcript. Compaction,
    // tools, approximations, lost observations and competing turns are never spoken.
    const { data } = await api.json('GET', route(id) + '/messages?order=latest&limit=40&offset=0');
    const rows = (data ?? []).map(message).filter(Boolean);
    const prompt = runMessageId(current.messageReceipt, rows, { nativeRow: current.userRowId, terminal: true, more: (data ?? []).length === 40 });
    const index = rows.findIndex(row => row.id === prompt && row.role === 'user');
    const after = rows.slice(index + 1);
    if (index < 0 || after.some(row => row.role === 'user')) return { status: 'unavailable' };
    const matches = after.filter(row => row.role === 'assistant' && !row.error && !row.truncated && row.text.trim() === value.voiceFinal);
    if (matches.length !== 1) return { status: 'unavailable' };
    return { status: 'completed', messageId: matches[0].id, text: value.voiceFinal };
   }
   return { status: entry?.complete && intent.id === id && intent.action === 'native-send' ? 'accepted' : 'unknown' };
  }
  if (input.action === 'send' || input.action === 'stop' || input.action === 'dialog-answer') return exclusive(id, async () => {
   if (!local(id)) refuse(); // Existing native chats are preview-only: do not create a second writer.
   const current = await status(id);
   const key = input.action === 'send' ? input.id : operationId;
   if (!UUID.test(key ?? '')) refuse();
   if (input.action === 'send') {
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32000 || input.attachments?.length || input.mode && input.mode !== 'steer') refuse();
    const voice = input.responseStyle === 'voice-brief';
    if (input.responseStyle !== undefined && (!voice || input.mode !== undefined || input.controlRef !== undefined || input.replyTo !== undefined
      || input.text.length > 2000 || /^\s*\//.test(input.text))) refuse();
    const intent = { action: 'native-send', id, text: input.text, mode: input.mode ?? null, controlRef: input.mode === 'steer' ? input.controlRef ?? null : null, ...(voice ? { voice: true } : {}) };
    const prior = await journal.lookup(key);
    if (prior) return journal.run(key, intent, refuse); // Completed receipt, else fenced, never replay after retention expiry.
    // The composer's default mode is `steer`: with nothing running there is nothing to steer, so the message
    // starts a new run. Only a view that knew no run or exactly the finished one may do that; a stale view of
    // another run stays refused.
    const idle = !current.runId || terminal(current.status);
    const steer = input.mode === 'steer' && !(idle && (input.controlRef == null || input.controlRef === current.runId));
    if (current.uncertain || ['unknown', 'abandoned'].includes(current.status) || steer && (!current.runId || input.controlRef !== current.runId || current.status !== 'running') || !steer && !idle) refuse();
    return journal.run(key, intent, async () => {
     if (steer) {
      const result = await api.json('POST', '/v1/runs/' + current.runId + '/steer', { input: input.text });
      if (result.run_id !== current.runId || result.accepted !== true) refuse();
      // Steers on this API are injected out of band and have no native user
      // row. Do not infer their completion from the enclosing run alone.
      await save(next => { const row = next.sessions[id]; row.steerIds = [...(row.steerIds ?? []), key].slice(-64); });
      return { accepted: true, deliveryStatus: 'steer-queued' };
     }
     // Bounded pre-admission transcript watermark for old native run APIs.
     // A read failure only disables attribution; it is not permission to retry.
     let floor;
     try {
      const page = await history(id);
      if (current.messageReceipt) await messageStatuses(id, current, page);
      floor = page.messages.at(-1)?.id ?? null;
     } catch { /* use only explicit native row receipts */ }
     await save(next => { next.sessions[id].uncertain = true; });
     // `instructions` is the run's ephemeral system prompt: the WebUI dashboard guide, as the PI connector injects it.
     const receipt = await api.json('POST', '/v1/runs', { session_id: id, input: input.text, instructions: voice ? WEBUI_GUIDE + '\n\n' + VOICE_BRIEF : WEBUI_GUIDE }, { 'Idempotency-Key': key });
     if (!runID(receipt.run_id)) refuse();
     await save(next => { Object.assign(next.sessions[id], { runId: receipt.run_id, status: receipt.status, uncertain: false, steerIds: [],
      messageReceipt: { id: key, digest: messageDigest(input.text), ...(voice ? { voice: true } : {}), ...(floor === undefined ? {} : { floor }), ...(Number.isSafeInteger(receipt.user_row_id) && receipt.user_row_id > 0 ? { nativeRowId: receipt.user_row_id } : {}) } }); });
     observers.get(id)?.abort.abort(); observers.delete(id);
     observe(id, receipt.run_id, current.title);
     return { accepted: true, admissionId: receipt.run_id };
    });
   }
   if (!current.runId || terminal(current.status) || current.uncertain || input.action === 'stop' && input.controlRef !== current.runId) refuse();
   if (input.action === 'stop') return journal.run(key, { action: 'native-stop', id, runId: current.runId }, async () => {
    const result = await api.json('POST', '/v1/runs/' + current.runId + '/stop', {});
    if (result.run_id !== current.runId) refuse();
    return { stopped: true };
   });
   const dialog = approvalDialog(current).find(row => row.id === input.id && row.generation === input.generation);
   const choice = input.answer?.cancelled ? 'deny' : input.answer?.value;
   if (!dialog || !dialog.options.includes(choice)) refuse();
   return journal.run(key, { action: 'native-approval', id, runId: current.runId, promptId: input.id, choice }, () => api.json('POST', '/v1/runs/' + current.runId + '/approval', { request_id: input.id, choice }));
  });
  refuse();
 }
 return { features: RUN_FEATURES, log, projection, async dispatch(...args) { return bound(await dispatch(...args)); }, async stop() { stopped = true; clearInterval(statusTimer); await mcpTools.stop(); await reactions.stop(); for (const item of observers.values()) item.abort.abort(); await api.stop(); await Promise.allSettled([...observers.values()].map(item => item.task).concat(statusPoll ?? [])); await writes; } };
}
