import { createContextWindows } from './context-window.mjs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { createMediaStore, validatePromptImages } from './media.mjs';
import { verifyDecodedImage } from './media-decode.mjs';
import { mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { createOwnerServer } from './owner-server.mjs';
import { PersistentRpc, recoverRpc } from './persistent-rpc.mjs';
import { SessionCatalog } from './catalog.mjs';
import { NativeHistoryReader } from './native-history-reader.mjs';
import { readWork, joinTurn } from './work-list.mjs';
import { createToolRun, stepFromRecords } from './tool-run.mjs';
import { choices as modelChoices, currentChoice, checkChoice } from './model-choice.mjs';
import { commandStatus } from './command-status.mjs';
import { commandReceipt, historyPage, historyOutline, historyAround, jsonPrefix, textChunk, imageChunk, imageSummaries, quiet } from './history-page.mjs';
import { createEventLog, createPiEventNormalizer } from './event-log.mjs';
import { documentChunk, withDocuments } from './chat-documents.mjs';
import { createPiReactions } from './reactions.mjs';
import { createModelPreviews } from './model-preview.mjs';
import { VOICE_FEATURE, VOICE_COMMAND, VOICE_STATUS, voicePrompt } from './voice-turn.mjs';

export function projectEntries(entries, leafId) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const branch = [], seen = new Set();
  let entry = byId.get(leafId);
  while (entry && !seen.has(entry.id)) { seen.add(entry.id); branch.unshift(entry); entry = byId.get(entry.parentId); }
  return branch.filter(entry => commandReceipt(entry) || entry.type === 'message' && ['user', 'assistant', 'toolResult'].includes(entry.message?.role)).map(entry => commandReceipt(entry) ?? ({
    id: entry.id, role: entry.message.role,
    text: typeof entry.message.content === 'string' ? entry.message.content : (entry.message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
    timestamp: entry.timestamp ?? entry.message.timestamp,
    ...(entry.message.role === 'assistant' ? { thinking: (Array.isArray(entry.message.content) ? entry.message.content : []).filter(block => block.type === 'thinking').map(block => block.thinking ?? '').join('\n'), toolCalls: (Array.isArray(entry.message.content) ? entry.message.content : []).filter(block => block.type === 'toolCall').map(block => ({ id: block.id, name: block.name, arguments: block.arguments })) } : {}),
    ...(entry.message.role === 'toolResult' ? { toolCallId: entry.message.toolCallId, toolName: entry.message.toolName, isError: entry.message.isError === true } : {}),
  }));
}

/** A folder name the picker may create: one path segment, no hidden/relative names, no control characters. */
export function validFolderName(name) {
  return typeof name === 'string' && name === name.trim() && name.length >= 1 && name.length <= 128 && !/[\\/\u0000-\u001f\u007f]/.test(name) && !name.startsWith('.') && name !== '..';
}

/** Loopback-only HTTP surface, reached through the dashboard's same-origin proxy.
 * This is not a remotely deployable multiuser authentication service. */
export async function createPiService({ directory, roots, port = 0, executable = 'pi', makeRpc = options => new PersistentRpc({ directory, ...options }), sessionRoots = [], sinks = [], workDirectory, defaultCwd, observePhase }) {
  if (!roots?.length) throw Error('Explicit workspace roots required');
  const allowed = await Promise.all(roots.map(root => realpath(root)));
  let configuredDefault;
  if (defaultCwd !== undefined) {
    if (typeof defaultCwd !== 'string' || !path.isAbsolute(defaultCwd)) throw Error('Default workspace must be an absolute directory');
    configuredDefault = await realpath(defaultCwd);
    if (!(await stat(configuredDefault)).isDirectory() || !allowed.some(root => configuredDefault === root || !path.relative(root, configuredDefault).startsWith('..') && !path.isAbsolute(path.relative(root, configuredDefault)))) throw Error('Default workspace outside allowed roots or not a directory');
  }
  const defaultDirectory = async () => {
    if (configuredDefault) return configuredDefault;
    const home = await realpath(homedir()).catch(() => undefined);
    return home && allowed.some(root => home === root || !path.relative(root, home).startsWith('..') && !path.isAbsolute(path.relative(root, home))) ? home : allowed[0];
  };
  const media = createMediaStore();
  // Retain identities for this adapter lifetime. Evicting a receipt would let
  // a repeated request dispatch the same input again.
  const idleSubmissions = new Map(), pendingIdle = new Map();
  const voiceTurns = new Map(), voiceSupport = new WeakMap();
  const submissionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  // Legacy configurations predate sessionRoots. Both readers must use the same
  // standard history root, otherwise live RPC owners can never find their files.
  const historyRoots = sessionRoots.length ? sessionRoots : [path.join(homedir(), '.pi', 'agent', 'sessions')];
  const catalog = new SessionCatalog(historyRoots);
  const nativeHistory = new NativeHistoryReader(historyRoots);
  await catalog.refresh();
  const owners = await createOwnerServer(directory), workers = new Map(), streams = new Set();
  // Every PI chat is a live process (~270 MB). The limit is generous and can be changed per machine; reaching it is reported by name, never as a generic conflict.
  const MAX_WORKERS = Math.max(1, Number.parseInt(process.env.PI_WEBUI_MAX_WORKERS ?? '', 10) || 24);
  let pendingCreations = 0, stopping = false;
  // Chats the operator closed while a reload of them was under way: the reload must not bring them back to life.
  const closedDuringReload = new Set();
  // At the limit a NEW chat must not be refused while idle chats hold processes: the one that has rested longest is released like
  // "release" does (only when idle and persisted; its history stays on disk and it resumes on demand). Busy chats are never touched,
  // and a pinned chat (the source of a fork in progress) is never released. The slot is RESERVED here, in the same synchronous step as the capacity
  // check, so concurrent requests can never exceed the limit; the caller releases it (pendingCreations--) when its creation ends.
  // Own use clock per chat (every request for it and every event it emits) merged with the catalog's file times, and holds that keep a
  // chat out of the release (a fork in progress pins its source).
  const lastUse = new Map(), pinned = new Map(), releasedAt = new Map(), previousBoot = new Set();
  const usedAt = worker => Math.max(lastUse.get(worker.id) ?? 0, catalog.activity(worker.id) ?? 0);
  const reserveSlot = async () => {
    const full = () => children.size + pendingCreations >= MAX_WORKERS;
    const tried = new Set();
    for (;;) {
      if (!full()) { pendingCreations++; return true; }
      const worker = [...workers.values()].filter(candidate => !reloading.has(candidate.id) && !pinned.has(candidate.id) && !tried.has(candidate) && !candidate.releasing && !candidate.closed && !candidate.busy && !commands.active(candidate.id))
        .sort((a, b) => usedAt(a) - usedAt(b))[0];
      if (!worker) return false;
      tried.add(worker); worker.releasing = true;
      try {
        const state = await worker.command('get_state');
        if (state.isStreaming || state.isCompacting || state.pendingMessageCount || worker.busy || commands.active(worker.id) || typeof state.sessionFile !== 'string') continue;
        const persisted = await stat(state.sessionFile).catch(() => undefined);
        if (!persisted?.isFile() || persisted.size === 0) continue;
        await worker.close();
        if (workers.get(worker.id) === worker) workers.delete(worker.id);
        // Marked as just released: the dashboard keeps its choice for this chat however old the file is ("Continue here" instead of a ghost).
        releasedAt.set(worker.id, Date.now()); if (releasedAt.size > 1000) releasedAt.delete(releasedAt.keys().next().value);
        broadcast({ type: 'sessions', sessions: list() });
      } catch { /* this one cannot be released now; try the next */ } finally { worker.releasing = false; }
    }
  };
  const resuming = new Set(), reloading = new Set(), RESUME_QUIET_MS = 20000;
  const creations = new Map();
  const liveTexts = new Map(), names = new Map(), liveThinking = new Map(), liveTools = new Map();
  // Extension point: `sinks` observe every stream envelope (auditing, forwarding).
  const log = createEventLog({ sinks });
  const commands = commandStatus(log);
  const normalizer = createPiEventNormalizer(log, { flushMs: 100 });
  let reactions;   // created below, once `remotePage` exists
  const toolRun = createToolRun();   // tool calls of the current/last turn, for the Agents panel
  // Optional isolated benchmark sink: no session identifiers, messages or tool data.
  const phase = name => {
    if (!observePhase) return;
    try { Promise.resolve(observePhase({ phase:name, ms:performance.now() })).catch(()=>{}); } catch { /* diagnostic only */ }
  };
  const recordEvent = ({ sessionId, event }) => {
    if (event.type === 'webui_voice_turn' || event.statusKey === VOICE_STATUS) {
      let receipt = event.receipt;
      if (event.statusKey === VOICE_STATUS) {
        try { receipt = JSON.parse(event.statusText); } catch { return; }
      }
      const turn = voiceTurns.get(receipt?.id);
      if (!turn || turn.sessionId !== sessionId || turn.until <= Date.now() || turn.result) return;
      if (receipt.status === 'admitted') { turn.admitted = true; turn.admit(true); }
      else if (receipt.status === 'completed' && turn.admitted && typeof receipt.messageId === 'string' && receipt.messageId.length <= 128 && typeof receipt.text === 'string' && receipt.text.length <= 240) {
        turn.result = { status: 'completed', messageId: receipt.messageId, text: receipt.text };
      } else if (receipt.status === 'approval' || receipt.status === 'unavailable') {
        turn.result = { status: receipt.status }; turn.admit(false);
      }
      return;
    }
    if (observePhase) {
      if (event.type==='tool_execution_start') phase('tool-start');
      if (event.type==='tool_execution_end') phase('tool-end');
      if (event.type==='agent_start') phase('turn');
      if (event.type==='agent_settled') phase('settled');
    }
    lastUse.set(sessionId, Date.now());
    if (event.type === 'session_info_changed') {
      const name = event.name ?? event.sessionName;
      if (typeof name === 'string') names.set(sessionId, name.slice(0, 300));
    }
    if (event.type === 'command.status' || event.type === 'extension_ui_request' && event.method === 'setStatus' && event.statusKey === 'webui:command') {
      try {
        const update = event.type === 'command.status' ? event.status : JSON.parse(event.statusText);
        commands.report(sessionId,update);
        if (['completed','failed','blocked'].includes(update.state)) trackEntries(sessionId);
      } catch { /* malformed UI events never interrupt a session */ }
    }
    toolRun.note(sessionId, event);
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') liveTexts.set(sessionId, ((liveTexts.get(sessionId) ?? '') + event.assistantMessageEvent.delta).slice(0, 100000));
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_delta') liveThinking.set(sessionId, ((liveThinking.get(sessionId) ?? '') + event.assistantMessageEvent.delta).slice(-12000));
    if (event.type === 'tool_execution_start') {
      const tools = liveTools.get(sessionId) ?? new Map();
      tools.set(event.toolCallId, { id: event.toolCallId, name: event.toolName, arguments: event.args, started: Date.now(), status: 'running' }); liveTools.set(sessionId, tools);
    }
    if (event.type === 'tool_execution_end') {
      const tool = liveTools.get(sessionId)?.get(event.toolCallId);
      if (tool) { tool.status = event.isError ? 'failed' : 'completed'; tool.durationMs = Date.now() - tool.started; }
    }
    if (event.type === 'message_end') { liveTexts.delete(sessionId); liveThinking.delete(sessionId); }
    if (event.type === 'agent_settled') { liveTexts.delete(sessionId); liveThinking.delete(sessionId); liveTools.delete(sessionId); }
    try { normalizer.handle(sessionId, event); } catch { /* Oversized/invalid native event never breaks the owner. */ }
    if (['message_end', 'agent_settled', 'session_info_changed', 'webui_compaction_end'].includes(event.type)) trackEntries(sessionId);
  };
  // Bounded last successful remote page per connected session. Never used for
  // mutations or as evidence that an owner is idle/available.
  const remotePages = new Map();
  const children = new Set();
  const readTimeoutMs = 3000; // A history read must have time to fall back before the relay times out.
  const list = () => {
    const live = [...owners.list(), ...[...workers.values()].map(worker => ({ id: worker.id, cwd: worker.cwd, name: 'PI · browser session', owner: 'rpc', features: ['image-prompt-v1'], connected: !worker.closed, ...(worker.closed ? { readOnly: true } : {}) }))];
    const active = new Set(live.map(session => session.id));
    const saved = catalog.list(), savedNames = new Map(saved.filter(session => session.name !== 'PI session').map(session => [session.nativeId, session.name]));
    const at = session => catalog.activity(session.id);
    // RPC owners have no registered title. Recover the native persisted name,
    // including after gateway restart; never let the generic live row hide it.
    return [...live.map(session => ({ ...session, ...commands.summary(session.id), name: names.get(session.id) ?? (session.owner === 'rpc' ? savedNames.get(session.id) : undefined) ?? session.name, ...(at(session) !== undefined ? { updatedAt: at(session) } : {}) })), ...saved.filter(session => !active.has(session.nativeId)).map(session => {
      const released = releasedAt.get(session.nativeId);
      return { ...session, ...(released !== undefined ? { releasedAt: released } : {}), ...(previousBoot.has(session.nativeId) ? { fromPreviousBoot: true } : {}) };
    })];
  };
  const broadcast = value => {
    if (value.event?.type === 'webui_voice_turn' || value.event?.statusKey === VOICE_STATUS) return;
    const bytes = `data: ${JSON.stringify(value)}\n\n`;
    for (const response of streams) { if (response.writableLength > 1024 * 1024) response.destroy(); else response.write(bytes); }
  };
  const watchConnection = worker => {
    const changed = () => {
      broadcast({ type: 'sessions', sessions: list() });
      log.append(worker.id, 'history.reset', { reason: 'owner-connection' });
    };
    worker.on('interrupted', changed);
    worker.on('reconnected', changed);
  };
  owners.events.on('diagnostic', value => console.error(JSON.stringify({ component: 'pi-owner-server', ...value })));
  owners.events.on('change', () => broadcast({ type: 'sessions', sessions: list() }));
  log.subscribe(envelope => broadcast({ type: 'stream', envelope }));
  owners.events.on('event', value => { recordEvent(value); broadcast(value); });
  const liveState = id => ({ liveText: liveTexts.get(id) ?? '', liveThinking: (liveThinking.get(id) ?? '').slice(-12000), liveTools: [...(liveTools.get(id)?.values() ?? [])].slice(-12).map(tool => ({ ...tool, arguments: JSON.stringify(tool.arguments ?? {}).slice(0, 2000) })) });
  // Bounded latest/older page. The stream position and live state are captured
  // together BEFORE the snapshot: every later event is then delivered on top of
  // the page. Entries already in the page merge idempotently by id; nothing that
  // happens while the snapshot is in flight can be skipped.
  // Context figures (see sessionUsage). Connectors started before this feature do
  // not report usage; their session file is read once per few seconds instead.
  const contextWindows = createContextWindows();
  const usageFallback = new Map();
  async function withContext(id, nativeOwner, page, before) {
    if (before) return {}; // Older pages carry no session figures.
    let usage = page.usage;
    if (!usage && nativeOwner) {
      const hit = usageFallback.get(id);
      if (hit && Date.now() - hit.at < 5000) usage = hit.usage;
      else {
        usage = (await nativeHistory.page(id, nativeOwner.cwd).catch(() => null))?.usage;
        usageFallback.set(id, { at: Date.now(), usage });
        while (usageFallback.size > 64) usageFallback.delete(usageFallback.keys().next().value);
      }
    }
    if (!usage) return {};
    const contextWindow = await contextWindows.resolve(usage.model);
    return { usage: { ...usage, contextWindow, percent: usage.tokens != null && contextWindow ? Math.min(100, usage.tokens / contextWindow * 100) : null } };
  }
  async function findSaved(id) {
    let saved = catalog.diskIdFor(id);
    if (!saved) { await catalog.refresh(); saved = catalog.diskIdFor(id); }
    return saved;
  }
  async function readHistory(id, owner, readLive) {
    if (id.startsWith('disk_')) return catalog.snapshot(id);
    try {
      if (owner?.closed) throw Error('PI broker unavailable');
      return await readLive();
    } catch (error) {
      if (error?.code === 'history-identity-changed' || error?.message === 'History cursor changed; reload conversation') throw error;
      if (!owner && !previousBoot.has(id)) throw error;
      const saved = await findSaved(id);
      if (!saved) throw error;
      // A file can prove history, never that a process is idle or safe to replace.
      const fallback = await catalog.snapshot(saved, { liveWorker: workers.has(id) });
      const interrupted = !!owner || workers.has(id) || owners.list().some(item => item.id === id);
      return { ...fallback, dialogs: [], ...(interrupted ? { busy: undefined, busyUnknown: true, stale: true, connectionState: 'interrupted' } : {}) };
    }
  }
  async function workerSnapshot(id, worker) {
    // Avoid get_entries on the bounded RPC pipe; read the validated session file instead.
    // PI's stored cwd can be the original symlink spelling of this workspace.
    const saved = await findSaved(id);
    // A brand-new worker may not have written its session file yet. Its
    // initial snapshot was captured before the worker became addressable;
    // any subsequent prompt invalidates it synchronously.
    if (!saved && worker.initialSnapshot) {
      const initialSnapshot = worker.initialSnapshot;
      const state = await worker.command('get_state', {}, readTimeoutMs);
      if (worker.initialSnapshot !== initialSnapshot) throw Error('Session history changed; reload conversation');
      return { ...initialSnapshot, readOnly: false, currentState: state };
    }
    if (!saved && (worker.persistent || commands.page(id).commands) && !worker.busy) {
      const state = await worker.command('get_state', {}, readTimeoutMs);
      return { entries: [], leafId: null, busy: worker.busy, sessionFile: state.sessionFile, dialogs: [...worker.dialogs.values()], readOnly: false };
    }
    if (!saved) throw Error('Session history unavailable');
    worker.initialSnapshot = undefined;
    const state = await worker.command('get_state', {}, readTimeoutMs);
    const history = { ...await catalog.snapshot(saved, { liveWorker: true }) };
    // The active leaf can move without appending to disk. Ask for the leaf using
    // a bounded suffix, rather than assuming the last persisted entry is active.
    if (history.entries.length) {
      const tail = await worker.command('get_entries', { since: history.entries.at(-1).id }, readTimeoutMs);
      if (!Array.isArray(tail.entries) || tail.entries.length || (tail.leafId !== null && !history.entries.some(entry => entry.id === tail.leafId))) {
        throw Error('Session history changed; reload conversation');
      }
      history.leafId = tail.leafId;
    }
    worker.observedBusy = state.isStreaming || state.isCompacting;
    worker.busy = worker.observedBusy || state.brokerBusy === true || !!worker.promptReservation;
    return { ...history, readOnly: false, busy: worker.busy, sessionFile: state.sessionFile, dialogs: [...worker.dialogs.values()].filter(dialog => !dialog.expiresAt || dialog.expiresAt > Date.now()) };
  }
  async function forkState(id, worker) {
    if (worker) {
      const state = await worker.command('get_state');
      worker.observedBusy = state.isStreaming || state.isCompacting;
      worker.busy = worker.observedBusy || state.brokerBusy === true || !!worker.promptReservation;
      return { busy: worker.busy, sessionFile: state.sessionFile };
    }
    const owner = owners.list().find(item => item.id === id);
    return owners.command(id, owner?.features?.includes('history-page-v1') ? 'snapshot-page' : 'snapshot', {});
  }
  function nativeSession(id) {
    if (id.startsWith('disk_')) return catalog.list().find(item => item.id === id)?.nativeId;
    if (workers.has(id) || owners.list().some(item => item.id === id) || (previousBoot.has(id) && catalog.diskIdFor(id))) return id;
  }
  const canVoice = async (id, worker, nativeOwner) => {
    if (stopping || reloading.has(id)) return false;
    if (!worker) return nativeOwner?.features.includes(VOICE_FEATURE) === true;
    if (worker.closed || worker.releasing) return false;
    let check = voiceSupport.get(worker);
    if (!check) {
      check = worker.command('get_commands', {}, 1500).then(value => {
        const supported = value?.commands?.some(cmd => cmd.name === VOICE_COMMAND && cmd.source === 'extension') === true;
        if (!supported) voiceSupport.delete(worker); // A native reload can add support.
        return supported;
      }).catch(() => { voiceSupport.delete(worker); return false; });
      voiceSupport.set(worker, check);
    }
    return check;
  };
  const chatMessages = (id, messages) => withDocuments(directory, nativeSession(id), quiet(messages).map(message => reactions.overlay(id, message)));
  async function remotePage(id, before, { fromDiskOnFailure = false } = {}) {
    const worker = workers.get(id), nativeOwner = owners.list().find(owner => owner.id === id);
    normalizer.flush(id);
    const live = liveState(id), stream = log.head(id);
    const readLive = async () => {
      if (worker) return workerSnapshot(id, worker);
      if (!nativeOwner) return owners.command(id, 'snapshot', {}, readTimeoutMs);
      if (!nativeOwner.features.includes('history-page-v1')) {
        const page = await nativeHistory.page(id, nativeOwner.cwd, before);
        if (!page) throw Error('Legacy history unavailable; full snapshot refused to preserve active owner');
        return { ...page, busy: true, busyUnknown: true, readOnly: false };
      }
      let page = await owners.command(id, 'snapshot-page', { before }, readTimeoutMs);
      // Older connectors send pages without images. Add only summaries backed by the saved file.
      if (!nativeOwner.features.includes('history-images-v1') && page?.messages?.length) {
        const entries = await nativeHistory.entries(id, nativeOwner.cwd).catch(() => null);
        if (entries) {
          const found = new Map();
          for (const entry of entries) if (Array.isArray(entry.message?.content)) { const images = imageSummaries(entry.message.content); if (images) found.set(entry.id, images); }
          if (found.size) page = { ...page, messages: page.messages.map(message => !message.images && found.has(message.id) ? { ...message, images: found.get(message.id) } : message) };
        }
      }
      return page;
    };
    const result = id.startsWith('disk_') || fromDiskOnFailure ? await readHistory(id, worker ?? nativeOwner, readLive) : await readLive();
    const { entries, leafId, sessionFile, currentState, legacy, ...state } = result;
    const page = entries ? { ...historyPage(entries, leafId, before), ...state, dialogs: state.dialogs ?? [] } : state;
    if (!before && currentState && page.usage) {
      const { model, thinkingLevel } = currentState;
      page.usage = { ...page.usage, provider: model?.provider, model: model?.id, thinkingLevel };
    }
    const liveFields = page.readOnly || before ? { liveText: '', liveThinking: '', liveTools: [] } : live;
    const voiceAvailable = !before && !page.stale && !page.readOnly && await canVoice(id, worker, nativeOwner);
    const response = { ...page, voiceAvailable, ...commands.page(id), ...(Array.isArray(page.messages) ? { messages: await chatMessages(id, page.messages) } : {}), ...(await withContext(id, nativeOwner, page, before)), ...liveFields, stream };
    // Reserve room for the relay envelope. Page older rows out before shortening a live preview.
    if (response.liveText && Buffer.byteLength(JSON.stringify(response)) > 225000) {
      let available = 225000 - Buffer.byteLength(JSON.stringify({ ...response, liveText: '' }));
      const needed = Buffer.byteLength(JSON.stringify(response.liveText));
      while (available < needed && response.messages?.length > 1) {
        available += Buffer.byteLength(JSON.stringify(response.messages.shift()));
        response.before = response.messages[0].id; response.historyTruncated = true;
      }
      if (available < needed) response.liveText = jsonPrefix(response.liveText, available);
    }
    return response;
  }
  // Emoji reactions (`reactions-v1`): annotations live in this gateway; a non-acknowledging one is delivered as the operator's reply, after the current
  // turn when the chat is busy (`followUp`), so it never interrupts work.
  reactions = await createPiReactions({
    directory, log,
    page: (id, before) => remotePage(id, before),
    wake: async (id, text) => {
      const worker = workers.get(id);
      if (worker) { worker.initialSnapshot = undefined; return worker.command('prompt', { message: text, streamingBehavior: 'followUp' }); }
      return owners.command(id, 'prompt', { text, mode: 'followUp' });
    },
  });
  // Durable entries become bounded stream events. The agent stays the source
  // of truth: this reads its latest bounded page and emits only what is new.
  // Clients merge by message id, so an overlapping tail is harmless.
  const tracked = new Map();
  const tracker = id => {
    let state = tracked.get(id);
    if (!state) { state = { last: undefined, userStatuses: new Map(), timer: undefined, running: false, again: false, failures: 0 }; tracked.set(id, state); while (tracked.size > 128) tracked.delete(tracked.keys().next().value); }
    return state;
  };
  const baseline = (id, last) => { const state = tracker(id); if (!state.last && last) state.last = last; };
  const trackEntries = id => {
    const state = tracker(id);
    if (state.timer) return;
    state.timer = setTimeout(async () => {
      state.timer = undefined;
      if (state.running) { state.again = true; return; }
      state.running = true;
      try {
        const page = await remotePage(id);
        const messages = page.messages ?? [], newest = messages.at(-1)?.id;
        // No baseline (tracker evicted, or no page served since start): a client
        // view could be older than this page, so it reloads one bounded page.
        const userStatuses = new Map(messages.filter(message => message.role === 'user' && message.deliveryStatus).map(message => [message.id, message.deliveryStatus]));
        if (!state.last) { state.last = newest; log.append(id, 'history.reset', { reason: 'baseline' }); }
        else if (newest !== state.last) {
          const index = messages.findIndex(message => message.id === state.last);
          const fresh = index < 0 ? undefined : messages.slice(index + 1);
          // Branch moved, cursor left the page or too many entries: one bounded
          // page reload is correct, a partial delta would silently skip history.
          if (!fresh || fresh.length > 8) log.append(id, 'history.reset', { reason: 'gap' });
          else for (const message of fresh) {
            try { log.append(id, 'entry.appended', { message }); }
            catch { log.append(id, 'history.reset', { reason: 'oversized' }); break; }
          }
          state.last = newest;
        }
        for (const [messageId, status] of userStatuses) {
          if (state.userStatuses.get(messageId) !== status) log.append(id, 'message.status', { messageId, status });
        }
        state.userStatuses = userStatuses;
        // Context figures follow the stream: send them only when they changed.
        const usageKey = page.usage ? JSON.stringify(page.usage) : undefined;
        if (usageKey && usageKey !== state.usageKey) { state.usageKey = usageKey; log.append(id, 'usage.update', { usage: page.usage }); }
        state.failures = 0;
      } catch {
        // Owner briefly unavailable: bounded retry, then a reset so clients
        // reload one bounded page instead of silently missing the entry.
        if (++state.failures <= 3) state.again = true;
        else { state.failures = 0; log.append(id, 'history.reset', { reason: 'unavailable' }); }
      }
      finally { state.running = false; if (state.again) { state.again = false; trackEntries(id); } }
    }, state.failures ? 1000 : 150);
  };
  // Keep the native startup independent of the lifetime of an HTTP/relay call.
  const previewChildren = new Set();
  const commandList = async worker => {
    const result = await worker.command('get_commands', {}, 15000);
    // RPC metadata includes local source paths, which the browser does not need.
    return (Array.isArray(result?.commands) ? result.commands : []).filter(item => typeof item?.name === 'string').map(({ name, description, source }) => ({ name, description, ...(source === 'skill' ? { kind: 'skill' } : {}) }));
  };
  // An unstarted chat has no owner; use a bounded, non-persistent native preview.
  // Never reuse a previous catalog: installed skills and extensions can change.
  const commandPreviews = createModelPreviews({ makeRpc, children: previewChildren, maxAgeMs: 0, load: async worker => ({ commands: await commandList(worker) }) });
  const readRpcCatalog = async worker => {
    try { return { commands: await commandList(worker) }; }
    catch { return { commands: [] }; };
  };
  const previews = createModelPreviews({ makeRpc, children: previewChildren, load: async worker => {
    const [available, state] = await Promise.all([worker.command('get_available_models', {}, 15000), worker.command('get_state', {}, 15000)]);
    if (!Array.isArray(available?.models) || !state || !('model' in state) || !('thinkingLevel' in state)) throw Error('Unsupported PI RPC');
    return { models: modelChoices(available.models), current: currentChoice(state.model, state.thinkingLevel) };
  } });
  const startupJobs = new Map();
  const createSession = async (body, json) => {
    // A retried creation (same idempotency key) returns the same worker instead of starting a second one.
    const key = typeof body.idempotencyKey === 'string' && /^[0-9a-f-]{36}$/i.test(body.idempotencyKey) ? body.idempotencyKey : undefined;
    const earlier = key ? creations.get(key) : undefined;
    if (earlier) { try {
      const id = await earlier;
      if (workers.has(id)) {
        if (workers.get(id).closed) return json(409, { error: 'PI startup/owner requires reconciliation', code: 'owner-unavailable' });
        return json(200, { id: workers.get(id).id });
      }
    } catch { /* A failed attempt may be retried. */ } creations.delete(key); }
    let settle, fail, retained = false;
    if (key) {
      // Creation identity is an ownership fence, not an LRU cache. Never evict
      // a live, starting or ambiguous native writer to admit another request.
      if (creations.size >= 256) return json(503, { error: 'Creation registry full', code: 'startup-capacity' });
      const attempt = new Promise((resolve, reject) => { settle = id => { retained = true; resolve(id); }; fail = reject; });
      attempt.catch(() => {}); creations.set(key, attempt);
    }
    if (!(await reserveSlot())) { fail?.(Error('limit')); if (key) creations.delete(key); return json(409, { error: 'PI worker limit reached', code: 'limit' }); }
    let slotCounted = true;
    try {
    // No folder chosen: use the same configured or legacy default as the preview.
    const wanted = typeof body.cwd === 'string' && body.cwd ? body.cwd : undefined;
    if (body.cwd !== undefined && body.cwd !== '' && typeof body.cwd !== 'string') return json(400, { error: 'Invalid workspace' });
    const cwd = await realpath(wanted ?? await defaultDirectory());
    if (!allowed.some(root => cwd === root || !path.relative(root, cwd).startsWith('..') && !path.isAbsolute(path.relative(root, cwd)))) return json(403, { error: 'Workspace outside allowed roots' });
    if (stopping) return json(503, { error: 'PI adapter shutting down' });
    const worker = makeRpc({ cwd, executable, ...(key ? { creationKey: key } : {}) });
    children.add(worker); worker.once('exit', () => children.delete(worker));
    pendingCreations--; slotCounted = false;
    let changedDuringCapture = false;
    const noteCaptureEvent = () => { changedDuringCapture = true; };
    worker.on('event', noteCaptureEvent);
    try {
      await worker.ready();
      // Only new workers, before any client can issue a prompt. Never use
      // a full RPC snapshot as a fallback for an existing/resumed session.
      const initialSnapshot = await worker.snapshot();
      if (!changedDuringCapture) worker.initialSnapshot = initialSnapshot;
    } catch (error) {
      if (worker.persistent && worker.mayOwnNative && !worker.nativeExited) {
        workers.set(worker.id, worker); worker.closed = true; worker.scheduleReconnect();
        // HTTP failure is not authority to delete an admitted creation.
        settle?.(worker.id);
        watchConnection(worker);
        worker.on('event', event => {
          for (const [oldId, current] of workers) if (current === worker && oldId !== worker.id) workers.delete(oldId);
          workers.set(worker.id, worker);
          if (key) creations.set(key, Promise.resolve(worker.id));
          recordEvent({ sessionId: worker.id, event }); broadcast({ sessionId: worker.id, event });
        });
      } else if (worker.persistent && (!worker.mayOwnNative || worker.nativeExited)) {
        children.delete(worker); workers.delete(worker.id);
      } else await worker.close();
      throw error;
    }
    finally { worker.off('event', noteCaptureEvent); }
    if (!worker.id || workers.has(worker.id) || owners.list().some(owner => owner.id === worker.id)) { await worker.close(); throw Error('Duplicate PI owner'); }
    workers.set(worker.id, worker);
    watchConnection(worker);
    worker.on('event', event => { worker.initialSnapshot = undefined; recordEvent({ sessionId: worker.id, event }); broadcast({ sessionId: worker.id, event }); });
    worker.once('exit', () => { workers.delete(worker.id); if (key) creations.delete(key); broadcast({ type: 'sessions', sessions: list() }); });
    broadcast({ type: 'sessions', sessions: list() }); settle?.(worker.id); return json(201, { id: worker.id });
    } finally { fail?.(Error('not created')); if (key && !retained) creations.delete(key); if (slotCounted) pendingCreations--; }
  };
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json');
    const json = (status, data) => { res.writeHead(status); res.end(JSON.stringify(data)); };
    try {
      if (stopping) return json(503, { error: 'PI adapter shutting down' });
      const host = `127.0.0.1:${server.address().port}`;
      if (req.headers.host !== host || req.headers.origin && req.headers.origin !== `http://${host}` || req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return json(403, { error: 'Origin refused' });
      if (!['GET', 'POST'].includes(req.method)) return json(405, { error: 'Method refused' });
      if (req.method === 'POST' && (req.headers.origin !== `http://${host}` || req.headers['x-hayate-webui'] !== '1' || !req.headers['content-type']?.startsWith('application/json'))) return json(403, { error: 'Same-origin JSON required' });
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/api/pi/events' && req.method === 'GET') {
        if (streams.size >= 32) return json(503, { error: 'Too many streams' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ type: 'sessions', sessions: list() })}\n\n`);
        streams.add(res); const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
        res.on('close', () => { streams.delete(res); clearInterval(heartbeat); }); return;
      }
      if (url.pathname === '/api/pi/sessions' && req.method === 'GET') {
        await catalog.refresh(); return json(200, { sessions: list(), roots: allowed });
      }
      if (url.pathname === '/api/pi/capabilities' && req.method === 'GET') return json(200, { features: ['new-chat-model-v1', 'async-chat-create-v1', 'idle-submission-v1', VOICE_FEATURE] });
      if (url.pathname === '/api/pi/dirs' && req.method === 'GET') {
        // Folder picker: only directories, only inside the configured roots, bounded.
        const inside = target => allowed.some(root => target === root || !path.relative(root, target).startsWith('..') && !path.isAbsolute(path.relative(root, target)));
        const requested = url.searchParams.get('path');
        if (!requested) return json(200, { roots: allowed, defaultCwd: await defaultDirectory() });
        let directory; try { directory = await realpath(requested); } catch { return json(404, { error: 'Directory not found' }); }
        if (!inside(directory)) return json(403, { error: 'Workspace outside allowed roots' });
        const names = await readdir(directory, { withFileTypes: true }).catch(() => []);
        const entries = [];
        for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(directory, entry.name);
          const real = await realpath(full).catch(() => undefined);
          if (!real || !inside(real) || !(await stat(real).catch(() => undefined))?.isDirectory()) continue;
          entries.push({ name: entry.name, path: real });
          if (entries.length >= 500) break;
        }
        const parent = path.dirname(directory);
        return json(200, { directory, parent: directory !== parent && inside(parent) ? parent : null, entries });
      }
      let body = {};
      if (req.method === 'POST') {
        let text = '';
        for await (const chunk of req) { text += chunk; if (Buffer.byteLength(text) > 128 * 1024) return json(413, { error: 'Request too large' }); }
        body = JSON.parse(text);
      }
      if (['/api/pi/new-chat-models', '/api/pi/slash-commands'].includes(url.pathname) && req.method === 'POST') {
        const slash = url.pathname.endsWith('/slash-commands');
        if (body.cwd !== undefined && body.cwd !== '' && typeof body.cwd !== 'string') return json(400, { error: 'Invalid workspace' });
        let cwd;
        try { cwd = await realpath(body.cwd || await defaultDirectory()); } catch { return json(404, { error: 'Directory not found' }); }
        if (!allowed.some(root => cwd === root || !path.relative(root, cwd).startsWith('..') && !path.isAbsolute(path.relative(root, cwd))) || !(await stat(cwd)).isDirectory()) return json(403, { error: 'Workspace outside allowed roots' });
        const catalog = slash ? commandPreviews : previews;
        const preview = await catalog(cwd, executable);
        if (body.async !== true && preview.status === 'starting') await preview.done;
        if (preview.status === 'ready') return json(200, { ...preview.result, ...(body.async === true ? { status: 'ready' } : {}) });
        if (preview.status === 'failed') catalog.forgetFailure(preview);
        if (body.async === true) return json(preview.status === 'starting' ? 202 : 200, { status: preview.status, ...(preview.code ? { code: preview.code } : {}), retryAfterMs: 500 });
        return json(503, { error: slash ? 'Slash commands unavailable' : 'Model defaults unavailable', code: preview.code ?? 'preview-failed' });
      }
      if (url.pathname === '/api/pi/dirs' && req.method === 'POST') {
        // New folder for the picker: one plain name inside a folder that is inside the configured roots. Never a path, never recursive.
        const inside = target => allowed.some(root => target === root || !path.relative(root, target).startsWith('..') && !path.isAbsolute(path.relative(root, target)));
        const name = body?.name;
        if (typeof body?.path !== 'string' || !validFolderName(name)) return json(400, { error: 'A folder name without slashes is required' });
        let parent; try { parent = await realpath(body.path); } catch { return json(404, { error: 'Directory not found' }); }
        if (!inside(parent) || !(await stat(parent).catch(() => undefined))?.isDirectory()) return json(403, { error: 'Workspace outside allowed roots' });
        try { await mkdir(path.join(parent, name)); }
        catch (error) { return json(error?.code === 'EEXIST' ? 409 : error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 400, { error: error?.code === 'EEXIST' ? 'A folder with this name already exists' : 'The folder could not be created' }); }
        const created = await realpath(path.join(parent, name));
        return json(201, { directory: created, parent });
      }
      if (url.pathname === '/api/pi/sessions' && req.method === 'POST') {
        if (body.async !== true) return await createSession(body, json);
        const key = body.idempotencyKey;
        if (typeof key !== 'string' || !/^[0-9a-f-]{36}$/i.test(key)) return json(400, { error: 'Stable creation identity required', code: 'invalid' });
        const fingerprint = JSON.stringify({ cwd: body.cwd ?? '' });
        let job = startupJobs.get(key);
        if (job && job.fingerprint !== fingerprint) return json(409, { error: 'Creation identity belongs to another workspace', code: 'identity-conflict' });
        if (!job) {
          // Bound retained receipts, never evict a running startup.
          if (startupJobs.size >= 256) {
            for (const [id, old] of startupJobs) if (old.status === 'ready' || old.status === 'failed') { startupJobs.delete(id); break; }
            if (startupJobs.size >= 256) return json(503, { error: 'Startup queue full', code: 'startup-capacity' });
          }
          job = { fingerprint, status: 'starting' }; startupJobs.set(key, job);
          void createSession(body, (status, data) => {
            if (data.code === 'owner-unavailable') { job.status = 'unavailable'; job.code = 'owner-unavailable'; }
            else Object.assign(job, status < 300 ? { status: 'ready', id: data.id } : { status: 'failed', code: data.code ?? (status === 403 ? 'forbidden' : status === 400 ? 'invalid' : 'startup-failed') });
          }).catch(async () => {
            const id = await creations.get(key)?.catch(() => undefined);
            const worker = id && workers.get(id);
            job.status = worker && !worker.nativeExited ? 'unavailable' : 'failed';
            job.code = job.status === 'unavailable' ? 'owner-unavailable' : 'startup-failed';
          });
        } else if (job.status === 'unavailable') {
          const id = await creations.get(key)?.catch(() => undefined);
          const worker = id && workers.get(id);
          if (worker?.nativeExited) Object.assign(job, { status: 'failed', code: 'startup-failed' });
          else if (worker && !worker.closed && !worker.starting) Object.assign(job, { status: 'ready', id: worker.id, code: undefined });
        }
        // Deliver a definite failure once, then allow an explicit retry of the
        // retained identity. Ambiguous owners remain fenced, never evicted here.
        if (job.status === 'failed') startupJobs.delete(key);
        return json(job.status === 'starting' ? 202 : 200, { status: job.status, ...(job.id ? { id: job.id } : {}), ...(job.code ? { code: job.code } : {}), ...(job.status === 'starting' ? { retryAfterMs: 500 } : {}) });
      }
      const match = /^\/api\/pi\/sessions\/([a-zA-Z0-9_-]{1,128})(?:\/(prompt|idle-submission|voice-turn|abort|snapshot|dialog|release|close|rename|fork|media|changes|image|document|outline|around|work|step|resume|models|model|react|slash-commands))?$/.exec(url.pathname);
      if (!match) return json(404, { error: 'Unknown PI route' });
      const [, id, action = 'snapshot'] = match, worker = workers.get(id);
      if (req.method === 'GET' && action === 'idle-submission') {
        const key = url.searchParams.get('id');
        if (!key || !submissionId.test(key)) return json(400, { error: 'Invalid submission identity' });
        const receipt = idleSubmissions.get(`${id}:${key.toLowerCase()}`);
        return json(200, { status: receipt?.status ?? 'unknown', ...(receipt?.reason ? { reason: receipt.reason } : {}) });
      }
      lastUse.set(id, Date.now());
      if (action === 'voice-turn') {
        const nativeOwner = !worker && owners.list().find(owner => owner.id === id);
        if (req.method === 'GET') {
          const turn = voiceTurns.get(url.searchParams.get('id'));
          return json(200, turn?.sessionId === id && turn.admitted && turn.until > Date.now() && (nativeOwner || worker && !worker.closed)
            ? turn.result ?? { status: 'pending' } : { status: 'unavailable' });
        }
        if (req.method !== 'POST' || !voicePrompt(body?.id, body?.text)) return json(400, { error: 'Invalid Voice turn' });
        if (!await canVoice(id, worker, nativeOwner) || worker?.busy || worker?.dialogs?.size) return json(409, { error: 'Pi is not ready for Voice' });
        for (const [key, turn] of voiceTurns) if (turn.until <= Date.now()) voiceTurns.delete(key);
        if (voiceTurns.has(body.id) || voiceTurns.size >= 256 || [...voiceTurns.values()].some(turn => turn.sessionId === id && !turn.result)) return json(409, { error: 'Voice already submitted or busy' });
        const input = { id: body.id, text: body.text.trim() };
        let admit;
        const admitted = new Promise(resolve => { admit = resolve; });
        const turn = { sessionId: id, until: Date.now() + 120000, admit };
        voiceTurns.set(input.id, turn);
        const deadline = setTimeout(() => admit(false), 8000);
        try {
          const dispatch = worker ? worker.command('voice-turn', input, 8000) : owners.command(id, 'voice-turn', input, 8000);
          void dispatch.catch(() => admit(false));
          if (await admitted) return json(200, { accepted: true, admissionId: input.id });
          turn.result ??= { status: 'unavailable' };
          return json(409, { error: 'Pi Voice admission not confirmed' });
        } finally { clearTimeout(deadline); }
      }
      // (Close is not held back by a reload: closing the chat is exactly what ends a stuck one.)
      if (req.method === 'POST' && reloading.has(id) && action !== 'close') return json(409, { error: 'PI reload is in progress', code: 'not-delivered', reason: 'busy' });
      if (req.method === 'POST' && worker?.closed && action !== 'close') return json(503, { error: 'PI owner unavailable', code: 'not-delivered', reason: 'unavailable' });
      if (req.method === 'POST' && action === 'media') {
        if (!worker && !owners.list().some(owner => owner.id === id && owner.features.includes('image-prompt-v1'))) return json(409, { error: 'Reload this PI connector to enable image messages' });
        const result = media.chunk(id, body);
        if (result.id) {
          try { await verifyDecodedImage(media.get(id, result.id)); }
          catch { media.remove(id, result.id); return json(400, { error: 'Image is corrupt, animated or exceeds the 16 megapixel limit' }); }
        }
        return json(200, result);
      }
      if (req.method === 'GET' && action === 'document') {
        res.setHeader('Cache-Control', 'private, no-store');
        try {
          return json(200, await documentChunk(directory, nativeSession(id), url.searchParams.get('id'), Number(url.searchParams.get('offset'))));
        } catch { return json(404, { error: 'Document unavailable' }); }
      }
      if (req.method === 'GET' && (action === 'image' || action === 'around' && url.searchParams.has('textOffset'))) {
        // Bounded lazy read of one image or message continuation. Source of truth stays the session entries.
        try {
          // Never snapshot a live worker/owner for an image: that moves the whole session over its
          // bounded RPC pipe. Read the persisted session file read-only instead.
          const owner = worker ?? owners.list().find(item => item.id === id);
          // One image of a live session file is read as a stream; saved aliases use the validated catalog.
          const saved = id.startsWith('disk_') ? id : ((!owner && previousBoot.has(id)) || worker?.closed) ? await findSaved(id) : undefined;
          const entries = saved ? (await catalog.snapshot(saved)).entries : owner ? (await nativeHistory.entry(id, owner.cwd, url.searchParams.get('message') ?? ''))?.entries ?? null : null;
          if (!entries) return json(404, { error: 'Session history unavailable' });
          res.setHeader('Cache-Control', 'private, no-store');
          if (action === 'around') return json(200, textChunk(entries, url.searchParams.get('message'), Number(url.searchParams.get('textOffset'))));
          return json(200, imageChunk(entries, url.searchParams.get('message') ?? '', Number(url.searchParams.get('index') ?? 0), Number(url.searchParams.get('offset') ?? 0)));
        } catch (error) { return json(error.status ?? 500, { error: error.status ? error.message : 'Image unavailable' }); }
      }
      if (req.method === 'GET' && (action === 'outline' || action === 'around')) {
        // The whole chat's sent messages (outline) and a window around one message: from the owner when it can answer,
        // otherwise from the persisted session file (read-only), so connectors that predate this still work.
        try {
          normalizer.flush(id);
          const nativeOwner = owners.list().find(owner => owner.id === id);
          const ask = action === 'outline' ? { name: 'history-outline', data: {}, pure: historyOutline } : { name: 'history-around', data: { id: url.searchParams.get('message') ?? '' }, pure: (entries, leaf) => historyAround(entries, leaf, url.searchParams.get('message') ?? '') };
          const source = await readHistory(id, worker ?? nativeOwner, async () => {
            if (worker) return workerSnapshot(id, worker);
            if (nativeOwner?.features.includes('history-outline-v1')) return owners.command(id, ask.name, ask.data, readTimeoutMs);
            // Old connectors have no outline RPC. Read their history as a stream.
            const saved = nativeOwner && await (action === 'outline' ? nativeHistory.outlineEntries(id, nativeOwner.cwd) : nativeHistory.load(id, nativeOwner.cwd));
            if (!saved) throw Object.assign(Error('Session history unavailable'), { status: 404 });
            return saved;
          });
          const result = source.entries ? ask.pure(source.entries, source.leafId) : source;
          res.setHeader('Cache-Control', 'private, no-store');
          return json(200, Array.isArray(result?.messages) ? { ...result, messages: await chatMessages(id, result.messages) } : result);
        } catch (error) { return json(error.status ?? 500, { error: error.status ? error.message : 'History unavailable' }); }
      }
      if (req.method === 'GET' && action === 'work') {
        // Work of this chat (main steps, router/subagent runs) as the request-router extension records it. Only the NATIVE id of
        // a session known to this adapter is looked up; a session the adapter does not know has no work.
        const known = owners.list().find(owner => owner.id === id) ?? (workers.has(id) || (previousBoot.has(id) && catalog.diskIdFor(id)) ? { id } : undefined) ?? (id.startsWith('disk_') ? catalog.list().find(item => item.id === id) : undefined);
        const native = id.startsWith('disk_') ? known?.nativeId : known ? id : undefined;
        res.setHeader('Cache-Control', 'private, no-store');
        let work; try { work = native ? await readWork(native, workDirectory ? { directory: workDirectory } : {}) : { records: [], total: 0 }; } catch { return json(503, { error: 'Work unavailable' }); }
        // The turn's own tool calls (bash, read, edit ...) next to the planned work (todos, router and subagent runs): like the Hayate agents.
        const calls = known && !id.startsWith('disk_') ? toolRun.record(id, { connected: worker ? !worker.closed : owners.list().some(owner => owner.id === id) }) : undefined;
        return json(200, calls ? { records: joinTurn(calls, work.records).slice(0, 12), total: work.total + 1 } : work);
      }
      if (action === 'slash-commands' && req.method === 'GET') {
        const owner = owners.list().find(item => item.id === id);
        if (worker) return json(200, await readRpcCatalog(worker));
        if (owner?.features?.includes('slash-commands-v1')) return json(200, await owners.command(id, 'slash-commands', {}));
        return json(200, { commands: [] });
      }
      if (action === 'models' || action === 'model') {
        // Model and reasoning of this chat (`session-model-v1`). Only a chat whose PI is running here can switch: an RPC child through its own
        // commands, a native console through the connector. A saved chat has no running PI to ask: a fixed refusal, never a guess.
        if (req.method !== (action === 'models' ? 'GET' : 'POST')) return json(405, { error: 'Method refused' });
        const owner = owners.list().find(item => item.id === id);
        if (!worker && !owner?.features?.includes('session-model-v1')) return json(409, { error: owner ? 'Reload this PI connector to choose the model' : 'Only a running session can switch its model', code: 'not-available' });
        const read = async () => {
          if (worker) {
            const [available, state] = await Promise.all([worker.command('get_available_models'), worker.command('get_state')]);
            return { models: modelChoices(available?.models), current: currentChoice(state?.model, state?.thinkingLevel) };
          }
          return owners.command(id, 'models', {});
        };
        if (action === 'models') { res.setHeader('Cache-Control', 'private, no-store'); return json(200, await read()); }
        const { models, current } = await read();
        const checked = checkChoice(models, current, { model: body.model, thinking: body.thinking });
        if (checked.refused) return json(409, { error: 'Model choice refused', code: checked.refused });
        if (worker?.busy) return json(409, { error: 'The session is working: stop it or wait', code: 'busy' });
        try {
          if (worker) {
            if (checked.model) { const [provider, ...rest] = checked.model.split('/'); await worker.command('set_model', { provider, modelId: rest.join('/') }); }
            if (checked.thinking) await worker.command('set_thinking_level', { level: checked.thinking });
            const after = await worker.command('get_state');
            return json(200, { current: currentChoice(after?.model, after?.thinkingLevel) });
          }
          return json(200, await owners.command(id, 'choose-model', checked));
        } finally {
          // A choice can partially succeed even if a later command fails. Refresh
          // authoritative usage for every subscriber in either case.
          trackEntries(id);
        }
      }
      if (req.method === 'GET' && action === 'step') {
        // What ONE step of the turn was asked and what it answered (the Agents panel detail). Only sessions that ran a turn here have steps
        // (tool-run.mjs keys them by session id); the text is bounded there and shown as text by the browser.
        const callId = url.searchParams.get('call') ?? '';
        let step = toolRun.step(id, callId);
        if (callId && (!step || /^(write_plan_doc|write):/.test(step.label))) {
          // Not in the live turn (an earlier turn, a restarted gateway, a saved session): the session file holds every call and its result.
          const owner = worker ?? owners.list().find(item => item.id === id);
          const diskId = id.startsWith('disk_') ? id : !owner && previousBoot.has(id) ? await findSaved(id) : undefined;
          const saved = diskId ? catalog.list().find(item => item.id === diskId) : undefined;
          const native = saved?.nativeId ?? (owner ? id : undefined), cwd = saved?.cwd ?? owner?.cwd;
          const record = native && cwd ? await nativeHistory.toolStep(native, cwd, callId).catch(() => undefined) : undefined;
          const read = stepFromRecords(record);
          if (read) step = { ...read, id: callId };
          const args = record?.call?.arguments;
          if (record?.result && !record.result.isError && ['write_plan_doc', 'write'].includes(record.call?.name)
              && typeof args?.path === 'string' && args.path.length <= 512 && /\.md$/i.test(args.path)
              && typeof args.content === 'string' && Buffer.byteLength(JSON.stringify(args.content)) <= 90000) {
            step.document = { path: args.path, text: args.content };
          }
        }
        if (!step) return json(404, { error: 'Step not found' });
        res.setHeader('Cache-Control', 'private, no-store');
        return json(200, step);
      }
      if (req.method === 'GET' && action === 'changes') {
        // HTTP fallback for the streaming channel: same envelopes, bounded.
        const since = Number(url.searchParams.get('since') ?? 0);
        const epoch = url.searchParams.get('epoch') || undefined;
        normalizer.flush(id);
        return json(200, log.since(id, since, { epoch, limit: 128 }));
      }
      if (req.method === 'GET' && action === 'snapshot') {
        const remote = url.searchParams.get('view') === 'remote';
        const cursor = url.searchParams.get('before') || '';
        const pageKey = JSON.stringify([id, cursor]);
        const replyPage = data => {
          remotePages.delete(pageKey);
          remotePages.set(pageKey, data);
          while (remotePages.size > 16) remotePages.delete(remotePages.keys().next().value);
          return json(200, data);
        };
        try {
        if (remote) {
          const page = await remotePage(id, cursor || undefined, { fromDiskOnFailure: true });
          if (page.stale) return json(200, page); // Never cache a fallback as fresh or immutable.
          if (!cursor && !page.readOnly) baseline(id, page.messages?.at(-1)?.id);
          if (!cursor) return replyPage(page);
          // A closed page (cursor X) holds only ancestors of X. Session entries
          // are append-only with immutable parent links, so its content depends
          // on (session, X) alone and has a stable ETag. Browsers keep it but
          // revalidate each use (authorization always applies); unchanged = 304.
          const closed = { messages: page.messages, before: page.before, historyTruncated: page.historyTruncated, immutable: true };
          const etag = '"' + createHash('sha256').update(JSON.stringify(closed)).digest('base64url') + '"';
          res.setHeader('Cache-Control', 'private, no-cache'); res.setHeader('ETag', etag);
          remotePages.delete(pageKey); remotePages.set(pageKey, closed);
          while (remotePages.size > 16) remotePages.delete(remotePages.keys().next().value);
          if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return; }
          return json(200, closed);
        }
        const owner = worker ?? owners.list().find(item => item.id === id);
        const snapshot = await readHistory(id, owner, () => worker ? workerSnapshot(id, worker) : owners.command(id, 'snapshot', {}, readTimeoutMs));
        const messages = await withDocuments(directory, nativeSession(id), projectEntries(snapshot.entries, snapshot.leafId));
        return json(200, { ...snapshot, liveText: snapshot.readOnly ? '' : liveTexts.get(id) ?? '', messages });
        } catch (error) {
          if (error?.code === 'history-identity-changed') {
            for (const key of remotePages.keys()) if (JSON.parse(key)[0] === id) remotePages.delete(key);
            return json(409, { error: 'Session history changed; reload conversation' });
          }
          if (error?.message === 'History cursor changed; reload conversation') return json(409, { error: error.message });
          const retained = remote && remotePages.get(pageKey);
          if (!retained) throw error;
          res.setHeader('Cache-Control', 'no-store');
          return json(200, { ...retained, immutable: false, stale: true, readOnly: true, busy: undefined, dialogs: [], liveText: '', liveThinking: '', liveTools: [], connectionState: 'interrupted' });
        }
      }
      if (req.method === 'GET' && action === 'fork') {
        const source = list().find(session => session.id === id);
        if (!source) return json(404, { error: 'Session unavailable' });
        if (id.startsWith('disk_')) return json(200, { eligible: false, reason: 'Attach the original session before forking' });
        const snapshot = await forkState(id, worker);
        // A fork FROM A MESSAGE copies only what is already written before that message, so a running turn does not matter.
        // Only a fork of the whole session has to wait: it would copy a half finished turn.
        const fromMessage = url.searchParams.get('message') !== null;
        const reason = (snapshot.busy && !fromMessage) || worker?.releasing
          ? 'Wait for the original session to become idle before forking'
          : typeof snapshot.sessionFile !== 'string'
            ? 'Reload the connector in the original PI terminal with native /reload, then retry Fork. Restarting the gateway alone does not update a running PI extension.' : null;
        return json(200, { eligible: !reason, reason });
      }
      if (req.method === 'POST' && action === 'resume') {
        // Continue a SAVED session: a PI process of its own opens exactly this file. The id stays the session's own id, the saved entry
        // in the list is replaced by the live one.
        if (!id.startsWith('disk_')) return json(409, { error: 'This session is already connected' });
        // PI does not lock its session files and a terminal PI without the connector holds nothing open that could be detected: only the
        // operator knows that no terminal still has this session. The browser sends the confirmation with the click; nothing else starts it.
        if (body.acknowledged !== true) return json(409, { error: 'Confirm that no terminal has this session open', code: 'needs-confirmation' });
        const item = catalog.list().find(entry => entry.id === id);
        if (!item) return json(404, { error: 'Session unavailable' });
        // ONE resume per session at a time, reserved BEFORE anything asynchronous happens; ownership is checked again under the reservation
        // (a request that waited for the first one finds its live session instead of starting a second PI).
        if (resuming.has(item.nativeId) || reloading.has(item.nativeId)) return json(409, { error: 'This session is being continued', code: 'busy' });
        resuming.add(item.nativeId);
        let reservedSlot = false;
        try {
          const connected = workers.get(item.nativeId)?.id ?? owners.list().find(owner => owner.id === item.nativeId)?.id;
          if (connected) {
            if (workers.get(item.nativeId)?.closed) return json(409, { error: 'PI owner unavailable; reconcile existing process before resume', code: 'owner-unavailable' });
            return json(200, { id: connected });
          }
          // The file is checked AGAIN now: swapped for a symlink or another file since the scan -> refused; its CURRENT write time (not the
          // list's) says whether a terminal PI may be writing to it right now.
          const checked = await catalog.verify(id);
          if (!checked) return json(404, { error: 'Session unavailable' });
          const { file, mtime: written } = checked;
          if (Date.now() - written < RESUME_QUIET_MS) return json(409, { error: 'This session was written to a moment ago - it may be open in a terminal. Try again in a minute.', code: 'recently-written' });
          const cwd = await realpath(item.cwd).catch(() => undefined);
          if (!cwd) return json(409, { error: 'The folder of this session no longer exists', code: 'folder-missing' });
          if (!allowed.some(root => cwd === root || !path.relative(root, cwd).startsWith('..') && !path.isAbsolute(path.relative(root, cwd)))) return json(403, { error: 'Workspace outside allowed roots' });
          if (stopping) return json(503, { error: 'PI adapter shutting down' });
          if (!(await reserveSlot())) return json(409, { error: 'PI worker limit reached', code: 'limit' });
          reservedSlot = true;
          const worker = makeRpc({ cwd, executable, resume: file, nativeId: item.nativeId });
          children.add(worker); worker.once('exit', () => children.delete(worker));
          try { await worker.ready(); if (worker.id !== item.nativeId) throw Error('PI opened a different session'); }
          catch (error) {
            if (worker.persistent && worker.mayOwnNative) {
              workers.set(item.nativeId, worker); worker.closed = true;
              if (worker.id === item.nativeId) worker.scheduleReconnect();
              else worker.detach(); // Mismatch remains reserved, never routable as the requested session.
              watchConnection(worker);
              worker.on('event', event => { recordEvent({ sessionId: item.nativeId, event }); broadcast({ sessionId: item.nativeId, event }); });
              worker.once('exit', () => { workers.delete(item.nativeId); children.delete(worker); broadcast({ type: 'sessions', sessions: list() }); });
            } else if (worker.persistent) children.delete(worker);
            else await worker.close();
            throw error;
          }
          if (workers.has(worker.id) || owners.list().some(owner => owner.id === worker.id)) { await worker.close(); return json(409, { error: 'This session is already connected' }); }
          workers.set(worker.id, worker);
          watchConnection(worker);
          // The continued session keeps the name it had as a saved one (not "PI · browser session").
          if (item.name && item.name !== 'PI session') names.set(worker.id, item.name);
          worker.on('event', event => { recordEvent({ sessionId: worker.id, event }); broadcast({ sessionId: worker.id, event }); });
          worker.once('exit', () => { workers.delete(worker.id); broadcast({ type: 'sessions', sessions: list() }); });
          broadcast({ type: 'sessions', sessions: list() }); return json(201, { id: worker.id });
        } catch (error) { return json(502, { error: 'PI could not continue this session' }); } finally { if (reservedSlot) pendingCreations--; resuming.delete(item.nativeId); }
      }
      if (req.method === 'POST' && action === 'fork') {
        if (id.startsWith('disk_')) return json(409, { error: 'Attach the original session before forking' });
        // The source is pinned for the whole fork: a concurrent create/resume must not release it while this request waits for a slot or copies it.
        pinned.set(id, (pinned.get(id) ?? 0) + 1);
        let slot = false;
        try {
          if (!(slot = await reserveSlot())) return json(409, { error: 'PI worker limit reached', code: 'limit' });
          const source = list().find(session => session.id === id);
          if (!source) return json(404, { error: 'Session unavailable' });
          const snapshot = await forkState(id, worker);
          if ((snapshot.busy && body.entryId === undefined) || worker?.releasing) return json(409, { error: 'Wait for the original session to become idle before forking' });
          if (typeof snapshot.sessionFile !== 'string') return json(409, { error: 'Reload the connector in the original PI terminal with native /reload, then retry Fork' });
          const cwd = await realpath(source.cwd);
          if (!allowed.some(root => cwd === root || !path.relative(root, cwd).startsWith('..') && !path.isAbsolute(path.relative(root, cwd)))) return json(403, { error: 'Workspace outside allowed roots' });
          const entryId = body.entryId;
          if (entryId !== undefined && (typeof entryId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(entryId))) return json(400, { error: 'Invalid message to fork from' });
          const fork = makeRpc({ cwd, executable, forkFrom: snapshot.sessionFile });
          children.add(fork); fork.once('exit', () => children.delete(fork));
          let selectedText, copy;
          // PI makes a full copy of the source when the fork process starts. Choosing a message rewinds into a
          // second file, so the full copy is discarded again - also when the choice is refused. Only the file this
          // fork process created itself (a different path than the source, same folder) is ever removed.
          const discardCopy = async keep => {
            if (typeof copy === 'string' && copy !== keep && copy !== snapshot.sessionFile && copy.endsWith('.jsonl') && path.dirname(copy) === path.dirname(snapshot.sessionFile)) await rm(copy, { force: true }).catch(() => {});
          };
          try {
            await fork.ready(); if (!fork.id || fork.id === id || workers.has(fork.id) || owners.list().some(owner => owner.id === fork.id)) throw Error('Native fork did not create an independent session');
            if (entryId !== undefined) {
              // PI's own `fork` rewinds the copy to just before the chosen message (the original file is never
              // touched) and answers with that message's text.
              copy = fork.sessionFile;
              const rewound = await fork.command('fork', { entryId });
              if (rewound?.cancelled) throw Error('The fork was cancelled by a PI extension');
              selectedText = typeof rewound?.text === 'string' ? rewound.text.slice(0, 100000) : '';
              await fork.ready();
              await discardCopy(fork.sessionFile);
            }
          } catch (error) {
            // A transport failure/timeout is not proof of native exit. Never
            // unlink a fork file while its actual writer may still be alive.
            await fork.close(); await discardCopy(); throw error;
          }
          workers.set(fork.id, fork);
          watchConnection(fork);
          fork.on('event', event => { recordEvent({ sessionId: fork.id, event }); broadcast({ sessionId: fork.id, event }); });
          fork.once('exit', () => { workers.delete(fork.id); broadcast({ type: 'sessions', sessions: list() }); });
          names.set(fork.id, `${source.name} · Fork`);
          broadcast({ type: 'sessions', sessions: list() }); return json(201, { id: fork.id, title: `${source.name} · Fork`, ...(selectedText !== undefined ? { text: selectedText } : {}) });
        } finally { if (slot) pendingCreations--; if ((pinned.get(id) ?? 1) <= 1) pinned.delete(id); else pinned.set(id, pinned.get(id) - 1); }
      }
      if (id.startsWith('disk_') && req.method !== 'GET') return json(409, { error: 'Read-only disk session: attach a live owner before writing' });
      if (req.method === 'POST' && action === 'rename') {
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 300) return json(400, { error: 'Choose a session name (1–300 characters)' });
        if (worker?.releasing) return json(409, { error: 'Session release in progress' });
        const name = body.name.trim();
        if (worker) await worker.command('set_session_name', { name });
        else await owners.command(id, 'rename', { name });
        names.set(id, name); broadcast({ type: 'sessions', sessions: list() });
        return json(200, { renamed: true, name });
      }
      // The dashboard closed / archived / removed this chat: its PI process ends. Nothing is lost: a persisted conversation stays on disk
      // (resumable on demand), a chat that never got a single message has nothing to keep. Close means close: a running turn is aborted
      // and PI ends, there is no busy refusal.
      if (req.method === 'POST' && action === 'close') {
        if (!worker) return json(200, { closed: true, alreadyClosed: true });
        // Only another CLOSE is turned away. A release or idle eviction that is under way (and may be stuck) does not stand in the way of the
        // operator's close: it is superseded, its own polite close is upgraded by the abort.
        if (worker.operatorClosing) return json(409, { error: 'Session close already in progress', code: 'busy' });
        worker.operatorClosing = true; worker.releasing = true;
        try {
          // Close means close: abort whatever runs and end PI. No busy refusal.
          if (reloading.has(id)) closedDuringReload.add(id);
          // The conversation file for the 'just released' marker comes from the worker itself: asking an unresponsive PI must not delay the abort.
          const state = { sessionFile: worker.sessionFile };
          await worker.close({ abort: true });
          if (workers.get(id) === worker) workers.delete(id);
          if (typeof state.sessionFile === 'string') releasedAt.set(worker.id, Date.now());
          broadcast({ type: 'sessions', sessions: list() });
          return json(200, { closed: true });
        } finally { worker.releasing = false; worker.operatorClosing = false; }
      }
      if (req.method === 'POST' && action === 'release') {
        if (!worker) return json(409, { error: 'Only adapter-owned RPC sessions can be released' });
        if (worker.releasing) return json(409, { error: 'Session release already in progress' });
        worker.releasing = true;
        try {
          const state = await worker.command('get_state');
          if (state.isStreaming || state.isCompacting || state.pendingMessageCount || worker.busy || commands.active(id)) return json(409, { error: 'Session busy: stop or wait before releasing' });
          if (typeof state.sessionFile !== 'string') return json(409, { error: 'PI has not persisted this session yet' });
          const persistedFile = await stat(state.sessionFile).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
          if (!persistedFile?.isFile() || persistedFile.size === 0) return json(409, { error: 'Session has no persisted conversation yet' });
          await worker.close();
          if (workers.get(id) === worker) workers.delete(id);
          broadcast({ type: 'sessions', sessions: list() });
          return json(200, { released: true, cwd: worker.cwd, executable, args: ['--session', state.sessionFile], note: 'RPC owner exited. Resume once in a native console; do not start multiple writers.' });
        } finally { worker.releasing = false; }
      }
      if (worker?.releasing && req.method === 'POST') return json(409, { error: 'Session ownership release in progress' });
      if (req.method === 'POST' && action === 'dialog') {
        if (!worker || typeof body.id !== 'string' || !body.answer || typeof body.answer !== 'object') return json(409, { error: 'Only pending RPC dialogs accept responses; TUI dialogs stay with their owner' });
        return json(200, await worker.respondToDialog(body.id, body.answer));
      }
      if (req.method === 'POST' && action === 'react') {
        // Emoji reaction on one message (`reactions-v1`): kept in this gateway; a non-acknowledging emoji reaches the session as the operator's reply.
        if (!worker && !owners.list().some(owner => owner.id === id)) return json(409, { error: 'Session has no connected owner' });
        try { return json(200, await reactions.react(id, body)); }
        catch (error) { return json(400, { error: /^PI reaction unavailable/.test(error?.message) ? error.message : 'PI reaction unavailable' }); }
      }
      if (req.method !== 'POST' || !['prompt', 'abort'].includes(action)) return json(405, { error: 'Method refused' });
      if (action === 'prompt' && body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 4 || body.attachments.some(item => !item || typeof item.id !== 'string'))) return json(400, { error: 'Invalid image attachments' });
      if (action === 'prompt' && (typeof body.text !== 'string' || (!body.text.trim() && !body.attachments?.length) || body.text.length > 100000 || body.mode !== undefined && !['steer', 'followUp', 'idle'].includes(body.mode))) return json(400, { error: 'Invalid prompt or delivery mode' });
      if (action === 'prompt' && /^\/compact(?:\s|$)/.test(body.text.trim())) {
        if (body.attachments?.length || body.mode !== undefined || body.text.trim().slice(8).trim().length > 4000) return json(400, { error: 'Compact requires an idle session, no attachments or delivery mode, and at most 4000 instruction characters', code: 'not-delivered' });
        if (!worker) return json(409, { error: 'Compact currently requires an RPC-owned PI session', code: 'not-delivered' });
        const customInstructions = body.text.trim().slice(8).trim();
        const result = await worker.command('compact', customInstructions ? { customInstructions } : {});
        worker.initialSnapshot = undefined;
        return json(200, result);
      }
      if (action === 'prompt' && body.text.trim() === '/reload' && body.attachments?.length) return json(400, { error: 'Reload cannot include images; remove or keep them for a normal message' });
      if (action === 'prompt' && body.text.trim() === '/reload') {
        if (worker) {
          // Existing detached brokers keep their loaded JS across gateway updates.
          // Discover an already-loaded native command instead of restarting them
          // or sending an unknown /reload string to the model.
          reloading.add(id);
          try {
            let nativeCommands;
            try { ({ commands: nativeCommands } = await worker.command('get_commands')); } catch { /* Older detached brokers lack discovery, not permission. */ }
            const hasCommand = name => Array.isArray(nativeCommands) && nativeCommands.some(item => item.name === name && item.source === 'extension');
            const command = ['webui-rpc-reload', 'webui-reload-runtime'].find(hasCommand);
            // Reloading a detached owner in place keeps its original --extension path.
            // A pre-Voice checkout may already have the reload command, but that
            // command cannot load the current release's RPC extension.
            const upgrade = worker.persistent && Array.isArray(nativeCommands) && !hasCommand(VOICE_COMMAND);
            if (command && !upgrade) {
              if (command === 'webui-rpc-reload') await worker.command('reload');
              else await worker.command('prompt', { message: '/' + command });
              voiceSupport.delete(worker);
              worker.initialSnapshot = undefined;
            } else {
              // Upgrade an old broker only after its verified native exit. Keep
              // every other writer out until the same saved session is attached.
              const state = await worker.command('get_state');
              if (worker.busy || state.isStreaming || state.isCompacting || state.pendingMessageCount || pendingIdle.has(id) || pinned.has(id) || commands.active(id) || worker.dialogs?.size) return json(409, { error: 'PI is working; reload after the current response finishes', code: 'not-delivered', reason: 'busy' });
              if (typeof state.sessionFile !== 'string') throw Error('PI has no saved session to reload');
              const saved = await stat(state.sessionFile);
              if (!saved.isFile() || saved.size === 0) throw Error('PI has no saved session to reload');
              await worker.close();
              if (stopping) throw Error('PI adapter shutting down');
              if (closedDuringReload.delete(id)) return json(409, { error: 'The chat was closed during the reload', code: 'closed' });
              const replacement = makeRpc({ cwd: worker.cwd, executable, resume: state.sessionFile, nativeId: id });
              workers.set(id, replacement); children.add(replacement);
              watchConnection(replacement);
              replacement.on('event', event => { replacement.initialSnapshot = undefined; recordEvent({ sessionId: id, event }); broadcast({ sessionId: id, event }); });
              replacement.once('exit', () => { children.delete(replacement); if (workers.get(id) === replacement) workers.delete(id); broadcast({ type: 'sessions', sessions: list() }); });
              try { await replacement.ready(); }
              catch (error) { if (replacement.persistent && replacement.mayOwnNative) { replacement.closed = true; replacement.scheduleReconnect(); } throw error; }
              if (replacement.id !== id) throw Error('PI reload session identity mismatch');
            }
            return json(200, { accepted: true, operation: 'reload', completion: 'completed' });
          } finally { reloading.delete(id); closedDuringReload.delete(id); }
        }
        if (!owners.list().find(owner => owner.id === id)?.features?.includes('reload-v1')) return json(409, { error: 'Connected PI uses an older connector; reload once in its terminal or start a new native session to enable WebUI reload' });
        return json(200, await owners.command(id, 'reload'));
      }
      const piMode = body.mode;
      const trackedIdle = action === 'prompt' && piMode === 'idle' && body.submissionId !== undefined;
      let key, fingerprint;
      if (trackedIdle) {
        if (typeof body.submissionId !== 'string' || !submissionId.test(body.submissionId)) return json(400, { error: 'Invalid submission identity' });
        key = `${id}:${body.submissionId.toLowerCase()}`;
        fingerprint = createHash('sha256').update(JSON.stringify([body.text, body.attachments?.map(item => item.id) ?? []])).digest('hex');
        const previous = idleSubmissions.get(key);
        if (previous && previous.fingerprint !== fingerprint) return json(409, { error: 'Submission identity belongs to different input' });
        if (previous?.status === 'queued') return json(202, { queued: true });
        if (previous?.status === 'accepted') return json(200, { accepted: true });
        if (previous?.status === 'unknown') return json(409, { error: 'Previous acceptance unknown; not resent' });
        if ((!previous && idleSubmissions.size >= 4096) || (pendingIdle.get(id) ?? 0) >= 16) return json(409, { code: 'not-delivered', reason: 'idle-capacity' });
      }
      const images = validatePromptImages(action === 'prompt' && body.attachments?.length ? body.attachments.map(attachment => media.get(id, attachment.id)) : []);
      if (images.length > 4) return json(400, { error: 'At most four images' });
      const nativeOwner = !worker && action === 'prompt' ? owners.list().find(owner => owner.id === id) : undefined;
      if (images.length && !worker && !nativeOwner?.features.includes('image-prompt-v1')) return json(409, { error: 'Reload this PI connector to enable image messages' });
      if (worker && action === 'prompt') worker.initialSnapshot = undefined;
      if (!worker && action === 'prompt' && piMode === 'idle' && !nativeOwner?.features.includes('idle-prompt-v1')) return json(409, { error: nativeOwner ? 'Reload this PI connector to enable send when idle' : 'Session has no connected owner', code: 'not-delivered', reason: nativeOwner ? 'idle-reload' : 'unavailable' });
      if (action === 'prompt') phase('ingress');
      const dispatch = () => worker ? worker.command(action, action === 'prompt' ? { message: body.text, ...(images.length ? { images } : {}), ...(piMode ? { streamingBehavior: piMode } : {}) } : {}) : owners.command(id, action, action === 'prompt' ? { text: body.text, ...(piMode ? { mode: piMode } : {}), ...(images.length ? { images } : {}) } : body);
      if (trackedIdle) {
        const receipt = { fingerprint, status: 'queued' }; idleSubmissions.set(key, receipt);
        pendingIdle.set(id, (pendingIdle.get(id) ?? 0) + 1);
        // HTTP responds after admission to the adapter, not after Pi becomes
        // idle. The original owner command still controls the actual dispatch.
        void Promise.resolve().then(dispatch).then(() => { receipt.status = 'accepted'; }, error => {
          const refused = error?.notDelivered || ['PI owner rejected command', 'Session has no connected owner', 'PI owner busy'].includes(error?.message);
          receipt.status = refused ? 'rejected' : 'unknown';
          if (refused) receipt.reason = error.reason ?? (error.message === 'PI owner busy' ? 'busy' : 'rejected');
        }).finally(() => {
          const remaining = pendingIdle.get(id) - 1;
          if (remaining) pendingIdle.set(id, remaining); else pendingIdle.delete(id);
        });
        return json(202, { queued: true });
      }
      const result = await dispatch();
      // Only a native queue receipt distinguishes queued from accepted.
      // Older RPC owners omit disposition; don't guess based on display busy.
      const deliveryStatus = action === 'prompt' && worker && result?.disposition === 'queued' && ['steer', 'followUp'].includes(piMode)
        ? piMode === 'steer' ? 'steer-queued' : 'follow-up-queued' : undefined;
      json(200, deliveryStatus ? { ...result, deliveryStatus } : result ?? {});
    } catch (error) {
      // Do not log native data, paths, prompts or arbitrary exception messages.
      const reason = ['PI owner rejected command', 'PI disconnected; command outcome may be unknown', 'PI command timed out; outcome unknown; do not automatically retry', 'Session has no connected owner', 'PI owner busy', 'Legacy history unavailable; full snapshot refused to preserve active owner'].includes(error?.message) ? error.message : error?.name ?? 'Error';
      // The route is a fixed word of this adapter (never an id, path or text), so a failing kind of request can be found.
      const route = /^\/api\/pi\/sessions\/[a-zA-Z0-9_-]{1,128}(?:\/(prompt|abort|snapshot|dialog|release|rename|fork|media|changes|image|outline|around|react))?(?:\?|$)/.exec(req.url ?? '')?.[1] ?? (req.url?.startsWith('/api/pi/sessions') ? 'snapshot' : 'other');
      console.error('PI request failed:', req.method, route, '-', reason);
      // These three mean the command never reached PI's session (the owner said no, was busy, or is gone): a retry is safe, so the
      // refusal says so with a fixed code and the relay does not keep the attempt as "unknown".
      const notDelivered = req.method === 'POST' && route === 'prompt' && ['PI owner rejected command', 'Session has no connected owner', 'PI owner busy'].includes(error?.message);
      const timedOut = /timed out/.test(error?.message ?? '');
      const rejected = ['PI rejected command', 'PI owner rejected command', 'The fork was cancelled by a PI extension', 'PI has no saved session to reload', 'Session history changed; reload conversation'].includes(error?.message);
      const status = notDelivered ? (error.reason === 'busy' || error.message === 'PI owner busy' ? 409 : 503) : timedOut ? 504 : rejected ? 409 : 502;
      if (!res.headersSent) json(status, { error: 'PI operation failed or acceptance unknown; not automatically retried', code: notDelivered ? 'not-delivered' : timedOut ? 'outcome-unknown' : rejected ? 'command-rejected' : 'unavailable', ...(notDelivered && error.reason ? { reason: error.reason } : {}) }); else res.destroy();
    }
  });
  // Rediscover actual live owners; never resume a file or replay an input here.
  for (const worker of await recoverRpc(directory, { onRetired: id => previousBoot.add(id) })) {
    if (workers.has(worker.id) || owners.list().some(owner => owner.id === worker.id)) { worker.detach(); continue; }
    workers.set(worker.id, worker); children.add(worker);
    watchConnection(worker);
    if (/^[0-9a-f-]{36}$/i.test(worker.creationKey ?? '')) creations.set(worker.creationKey, Promise.resolve(worker.id));
    worker.on('event', event => {
      for (const [oldId, current] of workers) if (current === worker && oldId !== worker.id) workers.delete(oldId);
      workers.set(worker.id, worker);
      if (worker.creationKey) creations.set(worker.creationKey, Promise.resolve(worker.id));
      recordEvent({ sessionId: worker.id, event }); broadcast({ sessionId: worker.id, event });
    });
    worker.once('exit', () => {
      children.delete(worker); workers.delete(worker.id);
      if (worker.creationKey) creations.delete(worker.creationKey);
      releasedAt.set(worker.id, Date.now());
      broadcast({ type: 'sessions', sessions: list() });
    });
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, owners, async stop() {
    stopping = true;
    for (const stream of streams) stream.destroy();
    const closed = new Promise(resolve => server.close(resolve));
    // Gateway shutdown is not authorization to stop an agent turn. Persistent
    // brokers retain native stdin, prompt reservations and dialogs across restart.
    const results = await Promise.allSettled([...children, ...previewChildren].map(worker => worker.persistent ? worker.detach() : worker.close()));
    await closed;
    // Keep the private owner socket alive when a child could still be writing.
    // Shutdown failure is explicit; a later stop can retry after actual exit.
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'PI workers have not exited; ownership retained');
    await owners.close();
  } };
}
