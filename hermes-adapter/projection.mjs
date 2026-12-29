const clip = (value, limit = 300) => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, limit);
const text = value => typeof value === 'string' ? value : Array.isArray(value) ? value.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n') : '';
const turnStatuses = { complete: 'completed', completed: 'completed', error: 'failed', failed: 'failed', interrupted: 'incomplete', cancelled: 'cancelled' };
export const hermesTurnStatus = status => Object.hasOwn(turnStatuses, status) ? turnStatuses[status] : undefined;
export const hermesRowId = id => Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
export const hasOpenTodos = todos => Array.isArray(todos) && todos.some(todo => ['pending', 'running', 'in_progress', 'blocked'].includes(todo?.status));
export function message(row) {
 if (!row || row.display_kind === 'hidden' || !['user', 'assistant', 'system'].includes(row.role) || row.role === 'system' && row.row_kind !== 'compaction') return;
 const content = text(row.text ?? row.content);
 if (!content.trim() && !row.error) return;
 const id = row.row_id ?? row.id;
 if (id === undefined) return;
 // Hermes persists numeric message times as Unix seconds (Python time.time),
 // unlike the neutral WebUI contract's epoch milliseconds. Convert only here;
 // Pi/Hayate timestamps must not be reinterpreted by the shared renderer.
 const timestamp = typeof row.timestamp === 'number' ? row.timestamp * 1000 : row.timestamp;
 const validTime = (typeof timestamp === 'number' || typeof timestamp === 'string' && timestamp.trim() !== '') && Number.isFinite(new Date(timestamp).getTime());
 const displayed = row.row_kind === 'compaction' ? `Context compacted: ${content}` : content;
 return { id: String(id), role: row.role === 'system' ? 'assistant' : row.role, text: clip(displayed, 12000), ...(displayed.length > 12000 ? { truncated: true } : {}), ...(validTime ? { timestamp } : {}), ...(row.error ? { error: clip(row.error, 2000) } : {}) };
}
const taskState = status => ({ pending: 'pending', in_progress: 'running', running: 'running', completed: 'completed', done: 'completed', failed: 'failed', blocked: 'blocked', cancelled: 'blocked' }[status] ?? 'pending');
export function dialogs(snapshot) {
 return (snapshot.prompts ?? []).slice(0, 8).filter(p => ['approval', 'clarify'].includes(p.kind) && typeof p.prompt_id === 'string' && Number.isInteger(p.execution_generation)).map(p => ({
  id: p.prompt_id, kind: p.kind, generation: p.execution_generation,
  title: p.kind === 'approval' ? 'Hermes approval' : 'Hermes question',
  message: clip(p.command ?? p.question ?? p.description, 4000), method: p.kind === 'approval' ? 'select' : 'input',
  ...(p.kind === 'approval' ? { options: (p.choices ?? []).slice(0, 16).map(choice => clip(choice, 100)) } : {}),
 }));
}
/** Per-session bounded display cache. The native gateway remains authoritative. */
export function createProjection(log, { now = Date.now, onMessageStatus = () => {}, onVoiceResult = () => {} } = {}) {
 const sessions = new Map();
 const state = id => {
  let value = sessions.get(id);
  if (!value) {
   value = { snapshot: {}, tools: new Map(), children: new Map(), messageStatuses: new Map(), liveText: '', thinking: '', updatedAt: 0, lastSequence: 0, replayEpoch: undefined };
   if (sessions.size >= 200) sessions.delete(sessions.keys().next().value);
   sessions.set(id, value);
  }
  return value;
 };
 const append = (id, kind, data) => { try { log.append(id, kind, data); } catch { log.append(id, 'history.reset', {}); } };
 const bound = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };
 return {
  get: state,
  snapshot(id, snapshot) {
   const value = state(id); value.snapshot = snapshot; value.disconnected = false;
   value.replayEpoch = snapshot.replay_epoch; value.lastSequence = snapshot.last_sequence ?? 0;
   // A replacement snapshot must not retain an old turn's running tool or live output.
   value.tools.clear(); value.liveText = text(snapshot.info?.inflight?.assistant).slice(-12000); value.thinking = '';
   value.todo = snapshot.todo_state?.todos ?? [];
   for (const [childId, child] of value.children) if (child.state === 'active') value.children.set(childId, { ...child, state: 'open', runtime: 'Awaiting native roster' });
  },
  event(event) {
   const id = event.session_id; if (typeof id !== 'string' || !sessions.has(id)) return false;
   const value = state(id), data = event.payload ?? {};
   if (event.type === 'session.replay_gap' || value.replayEpoch && event.replay_epoch !== value.replayEpoch || Number.isInteger(event.seq) && event.seq > value.lastSequence + 1) return 'gap';
   if (!Number.isInteger(event.seq) || event.seq <= value.lastSequence) return false;
   value.lastSequence = event.seq; value.replayEpoch = event.replay_epoch;
   if (Number.isInteger(event.execution_generation)) value.snapshot.execution_generation = event.execution_generation;
   value.updatedAt = now();
   switch (event.type) {
    case 'message.delta':
     if (data.text === null) { value.liveText = ''; append(id, 'message.end', {}); break; }
     value.liveText = (value.liveText + text(data.text)).slice(-12000); value.snapshot.running = true;
     // Large native chunks become several bounded envelopes.
     for (let start = 0, delta = text(data.text); start < delta.length; start += 4000) append(id, 'text.delta', { delta: delta.slice(start, start + 4000) }); break;
    case 'reasoning.delta': case 'thinking.delta':
     value.thinking = (value.thinking + text(data.text)).slice(-12000);
     for (let start = 0, delta = text(data.text); start < delta.length; start += 4000) append(id, 'thinking.delta', { delta: delta.slice(start, start + 4000) }); break;
    case 'tool.start': case 'tool.complete': {
     const toolId = clip(data.tool_id ?? data.id, 80); if (!toolId) break;
     const previous = value.tools.get(toolId);
     const tool = { id: toolId, name: clip(data.name ?? previous?.name, 100), status: event.type === 'tool.start' ? 'running' : data.is_error ? 'failed' : 'completed', input: data.args === undefined ? previous?.input ?? '{}' : clip(JSON.stringify(data.args), 8000), output: clip(data.result_text ?? text(data.result) ?? '', 16000), startedAt: previous?.startedAt ?? now() };
     value.tools.set(toolId, tool); bound(value.tools, 60);
     if (Array.isArray(data.todos)) value.todo = data.todos.slice(0, 100);
     append(id, 'tool.status', { id: tool.id, name: tool.name, status: tool.status, startedAt: tool.startedAt }); break;
    }
    case 'todo.updated': if (Array.isArray(data.todos)) value.todo = data.todos.slice(0, 100); break;
    case 'tool.progress': {
     const tool = value.tools.get(data.tool_id); if (tool) tool.progress = clip(data.message ?? data.text, 500); break;
    }
    case 'session.info':
     value.snapshot = { ...value.snapshot, ...data, info: { ...value.snapshot.info, ...data } };
     if (Array.isArray(data.pending)) value.snapshot.running = data.pending.some(row => row.status === 'started');
     else if (['running', 'waiting', 'idle', 'unknown', 'terminal'].includes(data.execution_state)) value.snapshot.running = ['running', 'waiting'].includes(data.execution_state);
     append(id, 'turn.status', { busy: value.snapshot.running === true, controlRef: value.snapshot.execution_generation, waiting: value.snapshot.pending?.some(p => p.status === 'unknown') ? 'Turn lost during restart; resolve in native Hermes' : undefined }); break;
    case 'approval.request': case 'clarify.request': {
     const prompt = { ...data, kind: event.type.startsWith('approval') ? 'approval' : 'clarify', execution_generation: data.execution_generation ?? event.execution_generation };
     value.snapshot.prompts = [...(value.snapshot.prompts ?? []).filter(p => p.prompt_id !== prompt.prompt_id), prompt].slice(-8);
     const dialog = dialogs({ prompts: [prompt] })[0]; if (dialog) append(id, 'dialog.open', { dialog }); break;
    }
    case 'approval.settled': case 'clarify.settled': {
     value.snapshot.prompts = (value.snapshot.prompts ?? []).filter(p => p.prompt_id !== data.prompt_id); append(id, 'dialog.closed', { id: data.prompt_id }); break;
    }
    case 'message.complete':
     value.snapshot.running = false; value.snapshot.prompts = []; value.liveText = ''; value.thinking = '';
     value.outcome = data.status ?? (data.is_error ? 'failed' : 'completed');
     // A native completion may belong to a TUI user, a slash command, or
     // an automatic follow-up. Attribute only an explicitly persisted user row.
     const messageId = hermesRowId(data.persisted_turn?.user_row_id);
     const terminal = hermesTurnStatus(data.status ?? (data.is_error === true ? 'error' : undefined));
     const status = terminal === 'completed' && (data.completed === false || data.partial === true || hasOpenTodos(value.todo)) ? 'incomplete' : terminal;
     if (messageId && status) {
      value.messageStatuses.set(messageId, status); bound(value.messageStatuses, 256);
      onMessageStatus(id, messageId, status);
     }
     const receipt = data.persisted_turn;
     const answerId = hermesRowId(receipt?.final_assistant_row_id);
     if (typeof receipt?.submission_id === 'string') {
      const users = receipt.user_row_ids;
      const exact = status === 'completed' && receipt.complete === true && messageId && answerId &&
       Array.isArray(users) && users.length === 1 && hermesRowId(users[0]) === messageId;
      onVoiceResult(id, receipt.submission_id, event.admission_id ?? data.admission_id,
       exact ? { status: 'completed', messageId: answerId } : { status: 'unavailable' });
     }
     append(id, 'history.reset', {}); break;
    default:
     if (event.type.startsWith('subagent.') && typeof data.subagent_id === 'string') {
      const previous = value.children.get(data.subagent_id) ?? {};
      value.children.set(data.subagent_id, { ...previous, id: data.subagent_id, source: 'subagent', goal: clip(data.goal || previous.goal), model: clip(data.model || previous.model, 100), parentId: data.parent_id, updatedAt: value.updatedAt,
       state: event.type === 'subagent.complete' ? ['completed', 'success', 'done'].includes(data.status) ? 'returned' : 'interrupted' : event.type === 'subagent.spawn_requested' ? 'open' : 'active',
       runtime: clip(data.tool_name ?? data.summary ?? data.status ?? previous.runtime), tasks: [], }); bound(value.children, 30);
     }
   }
   return true;
  },
  roster(id, rows) {
   const value = state(id), current = new Set();
   for (const row of rows.slice(0, 30)) {
    if (typeof row.subagent_id !== 'string') continue; current.add(row.subagent_id);
    const old = value.children.get(row.subagent_id) ?? {};
    value.children.set(row.subagent_id, { ...old, id: row.subagent_id, source: 'subagent', goal: clip(row.goal), model: clip(row.model, 100), parentId: row.parent_id,
     updatedAt: old.updatedAt ?? (row.started_at ? row.started_at * 1000 : 0), state: ['completed', 'done', 'success'].includes(row.status) ? 'returned' : ['failed', 'cancelled', 'error', 'timeout', 'interrupted'].includes(row.status) ? 'interrupted' : row.status === 'running' ? 'active' : 'open', runtime: clip(row.last_tool ?? row.status), tasks: [] });
   }
   for (const [childId, row] of value.children) if (!current.has(childId) && row.state === 'active') value.children.set(childId, { ...row, state: 'open', runtime: 'No longer in live roster; outcome not confirmed' });
   // Prefer current children over old observations when the native roster changes.
   for (const childId of [...value.children.keys()]) if (value.children.size > 30 && !current.has(childId)) value.children.delete(childId);
   bound(value.children, 30);
  },
  work(id) {
   const value = state(id), snap = value.snapshot;
   const unknown = snap.pending?.some(p => p.status === 'unknown');
   const tasks = (value.todo ?? []).slice(0, 30).map((todo, index) => ({ id: clip(todo.id ?? index, 80), label: clip(todo.content ?? todo.text ?? todo.title), state: taskState(todo.status) }));
   const main = { id: 'main', source: 'main', goal: clip(value.goal?.title ?? snap.info?.title ?? 'Hermes session'), model: clip(snap.info?.model, 100),
    state: snap.running ? 'active' : 'open', updatedAt: value.updatedAt, tasks, hiddenTasks: Math.max(0, (value.todo?.length ?? 0) - 30),
    runtime: value.disconnected ? 'Hermes gateway disconnected; last execution outcome unknown' : value.observationOnly ? `Native run observations only · ${snap.running ? 'Running' : value.outcome ?? 'Outcome not yet observed'}${tasks.some(t => t.state !== 'completed') ? ' · Plan still open' : ''}` : unknown ? 'Turn lost during restart; resolve in native Hermes' : snap.prompts?.length ? 'Waiting for approval or answer' : snap.running ? 'Running' : tasks.some(t => t.state !== 'completed') ? 'Idle; plan still open' : 'Idle' };
   const tools = [...value.tools.values()];
   const records = [main, ...(tools.length ? [{ id: 'tools', source: 'turn', goal: 'Observed tool execution', state: snap.running ? 'active' : 'returned', updatedAt: value.updatedAt, tasks: tools.map(tool => ({ id: tool.id, label: tool.name, state: taskState(tool.status) })), hiddenTasks: 0 }] : []), ...value.children.values()];
   return { records, total: records.length };
  },
  step(id, callId) { const tool = state(id).tools.get(callId); if (!tool) return { output: 'Native tool output is no longer retained by the connector.', truncated: true }; return { input: tool.input, output: tool.output, truncated: tool.output.length >= 16000 || tool.previewOnly === true }; },
  disconnect(sessionId) { for (const [id, value] of sessions) { if (sessionId !== undefined && id !== sessionId) continue; value.tools.clear(); value.snapshot.running = false; value.disconnected = true; append(id, 'history.reset', {}); } },
 };
}
