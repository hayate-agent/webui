import { connectorState, operationJournal, UUID, ID } from './state.mjs';
import { commandStatus } from '../pi-adapter/command-status.mjs';
import { isSlashCommand } from './slash-command.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { hermesTurnStatus, message } from './projection.mjs';
import { noMcpTools } from './mcp-config.mjs';
import { VOICE_BRIEF, WEBUI_GUIDE } from './openui.mjs';

const ROUTE = '/api/platforms/hayate_webui/events';
const BASE_FEATURES = ['standalone-chats', 'idempotent-stream-create', 'session-bindings-v1'];
const deny = () => { throw Error('Gateway plugin operation unavailable; nothing replayed'); };
/** Opt-in supported platform plugin: native gateway owns both turns AND commands.
 * No adoption of native-runs chats, no CLI/TUI sidecar, no fabricated run control.
 */
export async function createPlatformService({ api, directory, nativeUrl, mcpTools = noMcpTools }) {
 const call = body => api.json('POST', ROUTE, body);
 const contract = await call({ action: 'capabilities' });
 if (contract.protocol !== 'hayate-webui-gateway-v1' || contract.native_commands !== true || contract.session_adoption !== false) deny();
 const voiceEnabled = contract.voice_turn === true;
 const FEATURES = [...BASE_FEATURES, ...(voiceEnabled ? ['voice-turn-v1'] : [])];
 const bindings = await connectorState(directory), journal = await operationJournal(directory), log = createEventLog();
 await bindings.profile('gateway-plugin:' + nativeUrl);
 const commands = commandStatus(log);
 function record(id, runId, name, status) {
  const prior = commands.page(id).commands?.find(row => row.runId === runId);
  const state = ({ pending:'accepted', processing:'running', 'output-ready':'waiting', completed:'unknown', unknown:'unknown', failed:'failed', cancelled:'cancelled' })[status];
  if (!state || prior?.state === state || prior && state === 'accepted') return;
  commands.report(id,{runId,command:name,seq:(prior?.seq ?? 0)+1,state,phase:status === 'output-ready' ? 'Output received · completion unconfirmed' : state === 'unknown' ? 'Gateway finished · outcome unconfirmed' : 'Hermes gateway'});
 }
 const watched = new Map(); let stopped = false, polling = false;
 const observe = async id => {
  const native = await call({ action: 'read', chat_id: id });
  for (const entry of (native.commands ?? []).slice(-10)) {
   if (typeof entry.text === 'string' && isSlashCommand(entry.text) && !commands.page(id).commands?.some(row => row.runId === entry.id))
    record(id,entry.id,entry.text.slice(1).split(/\s/,1)[0],'output-ready');
  }
  for (const row of native.submission_statuses ?? []) {
   const prior = commands.page(id).commands?.find(item => item.runId === row.id);
   if (prior) record(id,row.id,prior.command,row.status);
  }
  const signature = JSON.stringify([native.revision, native.busy]);
  if (watched.has(id) && watched.get(id) !== signature) {
   log.append(id, 'history.reset', {});
   log.append(id, 'turn.status', { busy: native.busy === true });
  }
  watched.set(id, signature);
  return native;
 };
 // Read-only observation, never resubmission. Watch only explicitly opened chats.
 const timer = setInterval(async () => {
  if (stopped || polling) return;
  polling = true;
  try { for (const id of watched.keys()) { if (stopped) break; if (selected(id)) await observe(id); } }
  catch { /* Preserve replay fences; next read/poll repairs observation only. */ }
  finally { polling = false; }
 }, 1000);
 timer.unref();
 const catalog = async () => {
  const result = await call({ action: 'list' });
  if (!Array.isArray(result.chats) || result.chats.length > 200 || result.chats.some(row => !UUID.test(row.id ?? '') || !ID.test(row.nativeId ?? ''))) deny();
  return result.chats;
 };
 const selected = id => UUID.test(id ?? '') && bindings.sessions[id]?.status === 'active';
 const owned = async id => { if (!UUID.test(id ?? '')) deny(); const row = (await catalog()).find(row => row.id === id); if (!row) deny(); return row; };
 const history = async (id, before) => {
  const row = await owned(id);
  if (before !== undefined && !/^\d{1,7}$/.test(before)) deny();
  const result = await api.json('GET', '/api/sessions/' + row.nativeId + '/messages?order=latest&limit=40&offset=' + (before ?? '0'));
  const messages = (result.data ?? []).map(message).filter(Boolean);
  while (Buffer.byteLength(JSON.stringify(messages)) > 100000) {
   const largest = messages.reduce((a, b) => a.text.length > b.text.length ? a : b);
   largest.text = largest.text.slice(0, Math.floor(largest.text.length / 2)); largest.truncated = true;
  }
  return { messages, ...((result.data ?? []).length === 40 ? { before: String(Number(before ?? 0) + 40) } : {}) };
 };
 async function dispatch(capability, input, operationId) {
  if (stopped || !input || typeof input !== 'object' || Array.isArray(input)) deny();
  if (capability === 'projects' && ['list', 'resolve'].includes(input.action)) return input.action === 'list' ? { projects: [], features: FEATURES } : { projectId: null, features: FEATURES };
  if (capability === 'streams') {
   if (input.action === 'slash-commands') {
    if (input.projectId != null || input.cwd !== undefined) deny();
    if (input.streamId !== undefined) await owned(input.streamId);
    const result = await call({ action: 'slash-commands', ...(input.streamId === undefined ? {} : { chat_id: input.streamId }) });
    return { commands: result.commands };
   }
   if (input.action === 'list') return { streams: (await catalog()).filter(row => selected(row.id)).map(row => ({ id: row.id, ...commands.summary(row.id), title: row.title, projectId: null })), features: FEATURES };
   if (input.action === 'create') {
    if (!UUID.test(input.idempotencyKey ?? '') || input.projectId != null || input.cwd !== undefined) deny();
    const result = await journal.run(input.idempotencyKey, { action: 'plugin-create', title: input.title ?? null }, async () => {
     const row = await call({ action: 'create', chat_id: input.idempotencyKey, title: String(input.title ?? 'Hermes WebUI').slice(0, 200) });
     if (row.id !== input.idempotencyKey || !ID.test(row.nativeId ?? '')) deny();
     return { id: row.id, title: row.title, projectId: null };
    });
    await bindings.select(result.id, 'active'); return result;
   }
  }
  if (capability === 'activity' && input.action === 'list') return { streams: [], features: FEATURES };
  if (capability !== 'messages') deny();
  if (input.action === 'sessions') {
   if (input.operation === 'list') return { sessions: (await catalog()).map(row => ({ id: row.id, name: row.title, chatStatus: bindings.sessions[row.id]?.status ?? 'unselected', owner: 'gateway-plugin' })) };
   await owned(input.sessionId);
   if (input.operation === 'set') { await bindings.select(input.sessionId, input.status); return { updated: true }; }
   if (input.operation === 'preview') return { messages: (await history(input.sessionId)).messages.slice(-3) };
   deny();
  }
  const id = input.streamId;
  if (!selected(id)) deny();
  if (input.action === 'dashboard-tools') {
   if (input.op === 'list') return { tools: (await mcpTools.list()).map(({ name, kind, description }) => ({ name, kind, description })) };
   if (input.op !== 'call' || typeof input.tool !== 'string') deny();
   return { result: await mcpTools.call(input.tool, input.args ?? {}, { readOnly: input.readOnly === true }) };
  }
  if (input.action === 'changes') { await observe(id); return log.since(id, input.since, { epoch: input.epoch }); }
  if (input.action === 'read') {
   const row = await owned(id), native = await observe(id), stream = log.head(id);
   const page = await history(id, input.before);
   // Gateway commands are often intentionally absent from agent/model history.
   // Retain a bounded presentation-only command result, not fabricated model messages.
   if (input.before === undefined) for (const entry of (native.commands ?? []).slice(-3)) {
    page.messages.push({ id: 'command:' + entry.id, role: 'user', text: String(entry.text).slice(0, 2000) });
    page.messages.push({ id: 'command-result:' + entry.id, role: 'assistant', text: String(entry.output).slice(0, 4000) });
   }
   const submissionStatuses = (Array.isArray(native.submission_statuses) ? native.submission_statuses : []).slice(-64)
    .filter(row => UUID.test(row?.id ?? '') && (['processing', 'unknown'].includes(row.status) || hermesTurnStatus(row.status)))
    .map(row => ({ id: row.id, status: hermesTurnStatus(row.status) ?? row.status }));
   return { id, ...commands.page(id), title: row.title, projectId: null, ...page, ...(input.before === undefined && submissionStatuses.length ? { submissionStatuses } : {}), stream, busy: native.busy === true, readOnly: false, voiceAvailable: voiceEnabled, activity: null };
  }
  if (input.action === 'submission-status') {
   if (!UUID.test(input.id ?? '')) deny();
   const entry = await journal.lookup(input.id);
   const intent = entry && JSON.parse(entry.fingerprint);
   if (intent?.id !== id) return { status: 'unknown' };
   if (input.voice === true && (!voiceEnabled || !entry.complete || intent.action !== 'plugin-voice' || input.runId !== input.id)) return { status: 'unavailable' };
   const result = await call({ action: 'operation-status', chat_id: id, operation_id: input.id });
   if (input.voice === true) {
    if (result.chatId !== id || result.operationId !== input.id || result.voice !== true) return { status: 'unavailable' };
    if (result.status === 'pending' || result.status === 'output-ready') return { status: 'pending' };
    if (result.status !== 'completed' || typeof result.voice_final !== 'string' || !result.voice_final.trim()) return { status: 'unavailable' };
    const page = await history(id);
    const index = intent.floor === null && page.before === undefined ? -1 : page.messages.findIndex(row => row.id === intent.floor);
    if (index < 0 && !(intent.floor === null && page.before === undefined)) return { status: 'unavailable' };
    const tail = page.messages.slice(index + 1);
    const users = tail.filter(row => row.role === 'user');
    const matches = tail.slice(tail.indexOf(users[0]) + 1).filter(row => row.role === 'assistant' && !row.error && !row.truncated && row.text.trim() === result.voice_final.trim());
    if (users.length !== 1 || users[0].text.trim() !== intent.text.trim() || matches.length !== 1) return { status: 'unavailable' };
    return { status: 'completed', messageId: matches[0].id, text: matches[0].text };
   }
   return { status: ['completed', 'output-ready'].includes(result.status) ? 'accepted' : 'unknown' };
  }
  if (input.action === 'send') {
   if (!UUID.test(input.id ?? '') || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32000 || input.attachments?.length || input.mode) deny();
   await owned(id);
   if (input.responseStyle !== undefined) {
    if (!voiceEnabled || input.responseStyle !== 'voice-brief' || input.controlRef !== undefined || input.replyTo !== undefined || input.text.length > 2000 || /^\s*\//.test(input.text)) deny();
    const previous = await journal.lookup(input.id);
    const floor = previous ? JSON.parse(previous.fingerprint).floor : (await history(id)).messages.at(-1)?.id ?? null;
    return journal.run(input.id, { action: 'plugin-voice', id, text: input.text, floor }, async () => {
     const result = await call({ action: 'voice-send', chat_id: id, operation_id: input.id, text: input.text, guide: WEBUI_GUIDE + '\n\n' + VOICE_BRIEF });
     if (result.chatId !== id || result.operationId !== input.id || result.voice !== true || !['pending', 'output-ready', 'completed'].includes(result.status)) deny();
     if (!watched.has(id)) watched.set(id, null);
     return { accepted: true, admissionId: input.id };
    });
   }
   return journal.run(input.id, { action: 'plugin-send', id, text: input.text }, async () => {
    const result = await call({ action: 'send', chat_id: id, operation_id: input.id, text: input.text, guide: WEBUI_GUIDE });
    if (result.chatId !== id || result.operationId !== input.id || !['completed', 'output-ready', 'pending', 'failed', 'cancelled'].includes(result.status)) deny();
    if (isSlashCommand(input.text)) record(id,input.id,input.text.slice(1).split(/\s/,1)[0],result.status);
    if (!watched.has(id)) watched.set(id, null);
    log.append(id, 'history.reset', {});
    // Pending is admission ONLY. Never label it completed or silently retry it.
    const deliveryStatus = result.status === 'completed' ? 'unknown' : hermesTurnStatus(result.status);
    return { accepted: true, operation: input.text.startsWith('/') ? 'command' : 'prompt', completion: hermesTurnStatus(result.status) ?? 'pending', ...(deliveryStatus ? { deliveryStatus } : {}), ...(result.output ? { output: String(result.output).slice(0, 12000) } : {}) };
   });
  }
  deny();
 }
 return { features: FEATURES, log, async dispatch(...args) { const result = await dispatch(...args); if (Buffer.byteLength(JSON.stringify(result)) > 220000) deny(); return result; }, async stop() { stopped = true; clearInterval(timer); await mcpTools.stop(); await api.stop(); } };
}
