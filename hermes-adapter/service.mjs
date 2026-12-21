import { realpath, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { commandStatus } from '../pi-adapter/command-status.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { connectorState, operationJournal, ID, UUID } from './state.mjs';
import { createProjection, dialogs, message, hermesRowId } from './projection.mjs';
import { createReactions } from './reactions.mjs';
import { executeSlash, isSlashCommand } from './slash-command.mjs';
import { noMcpTools } from './mcp-config.mjs';
import { VOICE_BRIEF, withGuide } from './openui.mjs';

export const FEATURES = ['idle-delivery-unsupported-v1', 'working-directory-v1', 'turn-control-v1', 'generation-control-v1', 'standalone-chats', 'reactions-v1', 'idempotent-stream-create', 'session-bindings-v1', 'dialog-answer-v1', 'work-list-v1', 'work-step-v1', 'voice-turn-v1'];
const deny = () => { throw Error('Hermes request refused'); };
const bounded = value => { if (Buffer.byteLength(JSON.stringify(value)) > 220000) throw Error('Hermes response exceeds relay budget'); return value; };
export const contains = (root, candidate) => { const relative = path.relative(root, candidate); return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep); };

export async function createHermesService({ gateway, directory, roots, sharedSessions = [], mcpTools = noMcpTools }) {
 if (!Array.isArray(roots) || !roots.length || roots.some(root => !path.isAbsolute(root)) || sharedSessions.some(id => !ID.test(id))) throw Error('Explicit Hermes roots and valid session IDs required');
 const allowedRoots = await Promise.all(roots.map(root => realpath(root)));
 for (const root of allowedRoots) if (!(await stat(root)).isDirectory()) throw Error('Hermes root must be a directory');
 const bindings = await connectorState(directory), journal = await operationJournal(directory);
 const log = createEventLog(), commands = commandStatus(log), writes = new Set(), attached = new Map(), repairs = new Map();
 const handoffs = new Map(), voiceTurns = new Map();
 const projection = createProjection(log, { onVoiceResult(id, submissionId, admissionId, result) {
  const turn = voiceTurns.get(submissionId);
  if (turn?.id !== id || turn.result !== undefined || typeof admissionId !== 'string' || !admissionId) return;
  if (turn.admissionId === admissionId) turn.result = result;
  else if (turn.admissionId === undefined && turn.early === undefined) turn.early = { admissionId, result };
 }, onMessageStatus(id, messageId, status) {
  const key = JSON.stringify([id,messageId]);
  handoffs.get(key)?.(status === 'incomplete' ? 'unknown' : status,'Hermes turn');
  handoffs.delete(key);
  const write = bindings.rememberCompletion(id, messageId, status).catch(() => {});
  writes.add(write); void write.then(() => writes.delete(write));
 } });
 const sendLocks = new Map();
 const sendExclusive = (id, fn) => { const task = (sendLocks.get(id) ?? Promise.resolve()).then(fn); const tail = task.catch(() => {}); sendLocks.set(id, tail); void tail.then(() => { if (sendLocks.get(id) === tail) sendLocks.delete(id); }); return task; };
 const shared = new Set(sharedSessions); let stopped = false;
 const safeDirectory = async value => { if (typeof value !== 'string' || value.length > 1024 || !path.isAbsolute(value)) return deny(); const canonical = await realpath(value); if (!allowedRoots.some(root => contains(root, canonical)) || !(await stat(canonical)).isDirectory()) return deny(); return canonical; };
 const selected = id => Object.hasOwn(bindings.sessions, id) && bindings.sessions[id].status === 'active';
 const authorized = id => ID.test(id ?? '') && (shared.has(id) || Object.hasOwn(bindings.sessions, id));
 const requireSelected = id => { if (!selected(id)) deny(); };
 let profileValidation = Promise.resolve(), validatedProfile;
 const validateProfile = () => {
  const profile = gateway.profileId; validatedProfile = undefined;
  profileValidation = bindings.profile(profile).then(() => { validatedProfile = profile; });
  void profileValidation.catch(() => { void gateway.stop(); });
  return profileValidation;
 };
 const request = async (method, params) => {
  await profileValidation;
  if (!gateway.ready || validatedProfile !== gateway.profileId) throw Error('Hermes gateway unavailable or profile not validated');
  return gateway.request(method, params);
 };
 async function attach(id) {
  requireSelected(id);
  if (attached.has(id)) return attached.get(id);
  const task = request('session.resume', { session_id: id, omit_messages: true }).then(snapshot => {
   if (snapshot.session_id !== id) throw Error('Hermes session identity mismatch');
   projection.snapshot(id, snapshot); return snapshot;
  });
  attached.set(id, task);
  try { return await task; } catch (error) { attached.delete(id); throw error; }
 }
 async function repair(id) {
  if (repairs.has(id)) return repairs.get(id);
  const task = (async () => {
   attached.delete(id); await attach(id); log.append(id, 'history.reset', {});
  })().finally(() => repairs.delete(id)); repairs.set(id, task); return task;
 }
 const onEvent = event => {
  if (stopped || !selected(event.session_id) || !attached.has(event.session_id)) return;
  const result = projection.event(event);
  if (result === 'gap') {
   for (const turn of voiceTurns.values()) if (turn.id === event.session_id && !turn.result) turn.result = { status: 'unavailable' };
   void repair(event.session_id).catch(() => {});
  }
 };
 const disconnected = () => { attached.clear(); voiceTurns.clear(); projection.disconnect(); };
 const ready = () => { void validateProfile().then(async () => { for (const [id, binding] of Object.entries(bindings.sessions)) if (binding.status === 'active') await attach(id).catch(() => {}); }).catch(() => {}); };
 gateway.on('event', onEvent); gateway.on('disconnected', disconnected); gateway.on('ready', ready);
 if (gateway.ready) await validateProfile();
 async function listing() {
  // Only the explicit host allowlist or previously chosen/created bindings are exported.
  const rows = new Map();
  for (const scope of ['live', 'stored']) {
   const result = await request('session.list', { scope, limit: 200 });
   for (const row of result.sessions ?? []) if (authorized(row.session_id)) rows.set(row.session_id, row);
  }
  return [...rows.values()].map(row => ({ id: row.session_id, name: String(row.title ?? 'Hermes session').slice(0, 300), busy: row.running === true, model: row.model, chatStatus: bindings.sessions[row.session_id]?.status ?? 'unselected', owner: 'gateway', canRename: false, ...(row.started_at ? { created: row.started_at * 1000 } : {}) }));
 }
 async function transcript(id, cursor) {
  if (!authorized(id)) deny();
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 8192)) deny();
  const result = await request('session.transcript', { session_id: id, order: 'latest', limit: 40, ...(cursor ? { cursor } : {}) });
  const messages = (result.rows ?? []).map(message).filter(Boolean);
  while (Buffer.byteLength(JSON.stringify(messages)) > 100000) {
   const largest = messages.reduce((a, b) => a.text.length >= b.text.length ? a : b);
   if (largest.text.length < 100) throw Error('Hermes transcript metadata exceeds budget');
   largest.text = largest.text.slice(0, Math.floor(largest.text.length / 2)); largest.truncated = true;
  }
  return { messages, before: result.next_cursor ?? undefined, historyReset: result.reset === true };
 }
 const reactionReady = async id => { const snapshot = await request('session.resume', { session_id: id, omit_messages: true }); if (snapshot.session_id !== id || snapshot.running || snapshot.pending?.some(row => ['unknown', 'started'].includes(row.status))) deny(); };
 const reactions = await createReactions({ directory, log, journal,
  writable: id => selected(id) && !shared.has(id), page: transcript, ready: reactionReady,
  wake: (id, text, key) => sendExclusive(id, async () => {
   // Recheck under the SAME admission lock as normal sends. Never queue a
   // reaction behind a newly admitted manual turn or replay an uncertain ACK.
   await reactionReady(id);
   return journal.run(key, { action: 'reaction-wake', id, text }, async () => {
    const receipt = await request('prompt.submit', { session_id: id, text, api_text: withGuide(text), submission_id: key, queued: false });
    if (receipt.status !== 'streaming') throw Error('Hermes wake outcome requires reconciliation');
    return { accepted: true };
   });
  }),
 });
 async function dispatch(capability, input, operationId) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) deny();
  if (capability === 'projects' && ['list', 'resolve'].includes(input.action)) return input.action === 'list' ? { projects: [], features: FEATURES } : { projectId: null, features: FEATURES };
  if (capability === 'streams') {
   if (input.action === 'directories') {
    if (input.path === undefined) return { roots: allowedRoots };
    const directory = await safeDirectory(input.path), entries = [];
    for (const entry of (await readdir(directory, { withFileTypes: true })).slice(0, 1000)) if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.')) entries.push({ name: entry.name, path: path.join(directory, entry.name) });
    const parent = path.dirname(directory);
    return { directory, parent: allowedRoots.some(root => contains(root, parent)) ? parent : null, entries: entries.slice(0, 200) };
   }
   if (input.action === 'create') {
    if (!UUID.test(input.idempotencyKey ?? '') || input.projectId != null) deny();
    const cwd = await safeDirectory(input.cwd ?? allowedRoots[0]);
    const contract = gateway.contract?.session_create;
    const params = { request_id: input.idempotencyKey, source: 'tui', cwd };
    if (!contract?.sources?.includes('tui') || Object.keys(params).some(key => !contract.parameters?.includes(key))) throw Error('Hermes launch contract unavailable');
    const result = await journal.run(input.idempotencyKey, { action: 'create', cwd, title: input.title ?? null }, async () => {
     const snapshot = await request('session.create', params);
     if (!ID.test(snapshot.session_id ?? '')) throw Error('Invalid Hermes session identity');
     return { id: snapshot.session_id, title: String(snapshot.info?.title ?? input.title ?? 'Hermes session').slice(0, 300), projectId: null };
    }, { retryPending: true });
    await bindings.select(result.id, 'active'); return result;
   }
   if (input.action === 'list') {
    const sessions = await listing();
    const known = new Map(sessions.map(session => [session.id, session]));
    const streams = Object.entries(bindings.sessions).filter(([, value]) => value.status === 'active').map(([id]) => ({ id, ...commands.summary(id), title: known.get(id)?.name ?? 'Hermes session', projectId: null, unavailable: !known.has(id) }));
    return { streams, features: FEATURES };
   }
  }
  if (capability === 'activity' && input.action === 'list') return { streams: (await listing()).filter(row => selected(row.id)).map(row => ({ id: row.id, projectId: null, activity: row.busy ? { busy: true } : null })), features: FEATURES };
  if (capability !== 'messages') deny();
  if (input.action === 'sessions') {
   if (input.operation === 'list') return { sessions: await listing() };
   if (!authorized(input.sessionId)) deny();
   if (input.operation === 'preview') return { messages: (await transcript(input.sessionId)).messages.slice(-3).map(row => reactions.overlay(input.sessionId, row)) };
   if (input.operation === 'set') {
    await bindings.select(input.sessionId, input.status);
    if (input.status !== 'active') { attached.delete(input.sessionId); await request('session.detach', { session_id: input.sessionId }).catch(() => {}); }
    return { updated: true };
   }
   deny();
  }
  const id = input.streamId; requireSelected(id);
  if (input.action === 'react') return reactions.react(id, input, operationId);
  if (input.action === 'changes') { if (!Number.isSafeInteger(input.since) || input.since < 0) deny(); return log.since(id, input.since, { epoch: input.epoch }); }
  if (input.action === 'read') {
   await attach(id);
   // Capture presentation and cursor BEFORE the asynchronous history read. Events emitted during it
   // remain replayable; stamping the later head could acknowledge text never included in this page.
   const value = projection.get(id), snapshot = structuredClone(value.snapshot), stream = log.head(id);
   const liveText = value.liveText, liveThinking = value.thinking, executions = [...value.tools.values()].map(({ input, output, ...tool }) => tool);
   const page = await transcript(id, input.before);
   const storedStatuses = bindings.sessions[id]?.messageStatuses;
   page.messages = page.messages.map(row => {
    const deliveryStatus = row.role === 'user' ? value.messageStatuses.get(row.id) ?? storedStatuses?.[row.id] ?? 'accepted' : undefined;
    return reactions.overlay(id, deliveryStatus ? { ...row, deliveryStatus } : row);
   });
   return bounded({ id, ...commands.page(id), title: snapshot.info?.title ?? 'Hermes session', projectId: null, ...page, voiceAvailable: !value.disconnected, controlRef: snapshot.execution_generation, busy: snapshot.running === true, busyUnknown: snapshot.pending?.some(p => p.status === 'unknown') === true,
    liveText, liveThinking, dialogs: dialogs(snapshot), stream, activity: snapshot.running ? { text: liveText, thinking: liveThinking, executions, tools: {} } : null });
  }
  if (input.action === 'work') {
   await attach(id);
   const [roster, control] = await Promise.allSettled([request('subagent.list', { session_id: id }), request('session.control.read', { session_id: id })]);
   if (roster.status === 'fulfilled') projection.roster(id, roster.value.subagents ?? []);
   if (control.status === 'fulfilled') projection.get(id).goal = control.value.control?.goal;
   const result = projection.work(id);
   if (roster.status === 'rejected') result.records[0].runtime += ' · Subagent projection unavailable';
   return bounded(result);
  }
  if (input.action === 'work-step') { if (typeof input.callId !== 'string' || input.callId.length > 80) deny(); await attach(id); return projection.step(id, input.callId); }
  if (input.action === 'dashboard-tools') {
   if (input.op === 'list') return { tools: (await mcpTools.list()).map(({ name, kind, description }) => ({ name, kind, ...(description ? { description } : {}) })) };
   if (input.op !== 'call' || typeof input.tool !== 'string') deny();
   return { result: await mcpTools.call(input.tool, input.args ?? {}, { readOnly: input.readOnly === true }) };
  }
  if (input.action === 'submission-status') {
   const entry = await journal.lookup(input.id); if (!entry?.complete) return { status: 'unknown' };
   const intent = JSON.parse(entry.fingerprint);
   if (input.voice === true) {
    const turn = voiceTurns.get(input.id);
    if (intent.action !== 'voice-send' || intent.id !== id || !entry.result?.accepted || input.runId !== input.id || turn?.id !== id) return { status: 'unavailable' };
    if (!turn.result) return dialogs(projection.get(id).snapshot).length ? { status: 'approval' } : { status: 'pending' };
    if (turn.result.status !== 'completed') return turn.result;
    const page = await transcript(id);
    const row = page.messages.find(row => row.id === turn.result.messageId && row.role === 'assistant' && !row.error && !row.truncated);
    return row ? { ...turn.result, text: row.text } : { status: 'unavailable' };
   }
   return { status: ['send', 'voice-send'].includes(intent.action) && intent.id === id && entry.result?.accepted ? 'accepted' : 'unknown' };
  }
  if (input.action === 'send') return sendExclusive(id, async () => {
   if (!UUID.test(input.id ?? '') || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32000 || input.attachments?.length || input.mode && !['steer', 'followUp', 'idle'].includes(input.mode)) deny();
   if (input.responseStyle !== undefined) {
    if (input.responseStyle !== 'voice-brief' || input.mode !== undefined || input.controlRef !== undefined || input.replyTo !== undefined || input.text.length > 2000 || /^\s*\//.test(input.text)) deny();
    const intent = { action: 'voice-send', id, text: input.text };
    return journal.run(input.id, intent, async () => {
     await attach(id);
     const snapshot = await request('session.resume', { session_id: id, omit_messages: true });
     if (snapshot.session_id !== id || snapshot.running !== false || snapshot.pending?.length || dialogs(snapshot).length) deny();
     for (const [key, turn] of voiceTurns) if (turn.until <= Date.now()) voiceTurns.delete(key);
     if (voiceTurns.size >= 256 || [...voiceTurns.values()].some(turn => turn.id === id && !turn.result)) deny();
     const turn = { id, until: Date.now() + 120000 };
     voiceTurns.set(input.id, turn);
     try {
      const ack = await request('prompt.submit', { session_id: id, text: input.text, api_text: withGuide(VOICE_BRIEF + '\n\n' + input.text), submission_id: input.id, queued: false });
      // The durable owner can ACK a fresh request while it is still queued; this is admission,
      // not completion. The native terminal event must bind both its admission and our submission.
      if (!['queued', 'started', 'terminal', 'streaming'].includes(ack.status) || ack.ref?.session_id !== id ||
          typeof ack.admission_id !== 'string' || !ack.admission_id || voiceTurns.get(input.id) !== turn) deny();
      turn.admissionId = ack.admission_id;
      if (turn.result === undefined && turn.early?.admissionId === turn.admissionId) turn.result = turn.early.result;
      delete turn.early;
      return { accepted: true, admissionId: input.id };
     } catch (error) { voiceTurns.delete(input.id); throw error; }
    });
   }
   const prior = await journal.lookup(input.id);
   // Hermes prompt.submit has no atomic idle-only admission; a snapshot check would race another turn.
   if (input.mode === 'idle') {
    if (prior) throw Error('Hermes prior submission requires reconciliation');
    return { refused: 'idle-unsupported' };
   }
   await attach(id); const snapshot = projection.get(id).snapshot;
   const slash = isSlashCommand(input.text);
   const steer = !slash && input.mode === 'steer';
   const intent = { action: 'send', id, text: input.text, mode: input.mode ?? null, ...(steer ? { controlRef: input.controlRef } : {}) };
   // Reuse a completed receipt even when the execution has since ended; unknown steer ACKs stay fenced.
   if (steer && !prior && (!snapshot.running || !Number.isInteger(input.controlRef) || input.controlRef !== snapshot.execution_generation)) throw Error('Hermes execution is no longer available for steering');
   return journal.run(input.id, intent, async () => {
    if (slash) {
     const report = commands.start(id,input.text.slice(1).split(/\s/,1)[0]);
     report('running','Hermes dispatch');
     try {
     const result = await executeSlash(request, id, input.text);
     if (['send', 'skill'].includes(result.type)) {
      if (typeof result.message !== 'string' || !result.message.trim()) throw Error('Hermes command returned no prompt');
      const receipt = await request('prompt.submit', { session_id: id, text: result.message, api_text: withGuide(result.message), submission_id: input.id, queued: input.mode === 'followUp' });
      if (receipt.ref?.session_id !== id) throw Error('Hermes admission session mismatch');
      const messageId = hermesRowId(receipt.user_row_id);
      if (messageId) {
       const prior = projection.get(id)?.messageStatuses?.get(messageId);
       if (prior) report(prior === 'incomplete' ? 'unknown' : prior,'Hermes turn');
       else {
        handoffs.set(JSON.stringify([id,messageId]),report);
        if (handoffs.size > 256) handoffs.delete(handoffs.keys().next().value);
        report('accepted','Handed to Hermes — see turn');
       }
      } else report('unknown','Handed to Hermes · no correlated result');
      return { accepted: true, ...(result.notice ? { output: String(result.notice).slice(0, 12000) } : {}) };
     }
     report(result.type === 'error' || result.error ? 'failed' : 'completed','Hermes command response');
     attached.delete(id); log.append(id, 'history.reset', {});
     return { accepted: true, operation: 'command', output: String(result.output ?? result.notice ?? '').slice(0, 12000), ...(result.type === 'prefill' && typeof result.message === 'string' ? { prefill: result.message.slice(0, 32000) } : {}) };
     } catch (error) {
      report('unknown','Check Hermes before retrying');
      throw error;
     }
    }
    const params = steer ? { session_id: id, text: input.text, execution_generation: input.controlRef } : { session_id: id, text: input.text, api_text: withGuide(input.text), submission_id: input.id, queued: input.mode === 'followUp' };
    const receipt = await request(steer ? 'session.steer' : 'prompt.submit', params);
    if (steer && receipt.status !== 'queued') throw Error('Hermes steer was not confirmed');
    if (!steer && !(input.mode === 'followUp' ? ['streaming', 'queued'] : ['streaming', 'queued', 'steered', 'redirected']).includes(receipt.status)) throw Error('Hermes submit outcome requires reconciliation');
    const messageId = hermesRowId(receipt.user_row_id);
    const deliveryStatus = steer || receipt.status === 'steered' || receipt.status === 'redirected' ? 'steer-queued' : receipt.status === 'queued' ? 'follow-up-queued' : undefined;
    return { accepted: true, ...(messageId ? { messageId } : {}), ...(deliveryStatus ? { deliveryStatus } : {}), ...(receipt.admission_id ? { admissionId: receipt.admission_id } : {}) };
   });
  });
  if (input.action === 'stop') {
   await attach(id); const snapshot = projection.get(id).snapshot;
   if (!Number.isInteger(input.controlRef) || !UUID.test(operationId ?? '')) deny();
   const prior = await journal.lookup(operationId);
   if (!prior && (!snapshot.running || input.controlRef !== snapshot.execution_generation)) throw Error('Hermes execution is no longer available for stop');
   return journal.run(operationId, { action: 'stop', id, controlRef: input.controlRef }, () => request('session.interrupt', { session_id: id, execution_generation: input.controlRef }).then(() => ({ stopped: true })));
  }
  if (input.action === 'dialog-answer') {
   await attach(id);
   const prompt = dialogs(projection.get(id).snapshot).find(dialog => dialog.id === input.id && dialog.generation === input.generation);
   if (!prompt || !UUID.test(operationId ?? '') || !input.answer || typeof input.answer !== 'object') deny();
   let value;
   if (prompt.kind === 'approval') { value = input.answer.cancelled ? prompt.options.find(choice => /deny|reject/i.test(choice)) : input.answer.value; if (!prompt.options.includes(value)) deny(); }
   else { if (!input.answer.cancelled && (typeof input.answer.value !== 'string' || input.answer.value.length > 8000)) deny(); value = input.answer.cancelled ? '' : input.answer.value; }
   return journal.run(operationId, { action: 'dialog-answer', id, prompt: input.id, generation: input.generation, answer: value }, () => request(prompt.kind === 'approval' ? 'approval.respond' : 'clarify.respond', { session_id: id, execution_generation: prompt.generation, prompt_id: prompt.id, [prompt.kind === 'approval' ? 'choice' : 'answer']: value }));
  }
  deny();
 }
 return {
  features: FEATURES, log, projection,
  async dispatch(capability, input, operationId) { await profileValidation; if (validatedProfile !== gateway.profileId) throw Error('Hermes profile not validated'); return bounded(await dispatch(capability, input, operationId)); },
  async stop() { stopped = true; await mcpTools.stop(); await reactions.stop(); gateway.off('event', onEvent); gateway.off('ready', ready); gateway.off('disconnected', disconnected); await gateway.stop(); await Promise.all(writes); },
 };
}
