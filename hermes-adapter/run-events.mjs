/** Translate the observed native /v1/runs SSE contract (Hermes .21/.22).
 * This is ONLY an observation adapter, not canonical RPC capability emulation.
 * No prompt replay, session adoption, generation or successful goal is invented.
 */
export function createRunEventProjection({ projection, sessionId, runId, title = 'Hermes native run', model }) {
 if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !/^run_[a-f0-9]{32}$/.test(runId)) throw Error('Explicit native run and session identities required');
 const tools = new Map(); let last = -1, ended = false, invalidated = false;
 projection.snapshot(sessionId, { session_id: sessionId, running: false, replay_epoch: runId, last_sequence: 0, info: { title, model } });
 projection.get(sessionId).children.clear();
 projection.get(sessionId).observationOnly = true;
 projection.get(sessionId).voiceFinal = undefined;
 const publish = (event, type, payload) => projection.event({ session_id: sessionId, replay_epoch: runId, seq: event.seq + 1, type, payload });
 return {
  ingest(event) {
   if (!event || event.run_id !== runId || !Number.isSafeInteger(event.seq) || event.seq < 0 || typeof event.event !== 'string') throw Error('Invalid scoped native run event');
   if (invalidated) throw Error('Native run observation requires explicit repair');
   if (event.seq <= last) return false;
   if (event.seq !== last + 1 || event.event === 'replay.truncated') {
    invalidated = true; projection.disconnect(sessionId); throw Error('Native run observation gap; bounded transcript/status repair required');
   }
   if (ended) throw Error('Native event received after terminal run outcome');
   last = event.seq;
   const value = projection.get(sessionId);
   // These are actual run events, not transport/keepalive evidence.
   value.snapshot.running = true;
   switch (event.event) {
    case 'tool.started': {
     const name = typeof event.tool === 'string' ? event.tool.slice(0, 100) : 'native tool';
     const id = `native_${event.seq}`;
     const pending = tools.get(name) ?? [];
     // Once pending-call detail exceeds the display budget, keep an ambiguity
     // sentinel rather than evicting an ID and mispairing a later completion.
     if (pending.length < 60 && !pending.includes(null)) pending.push(id); else pending.splice(0, pending.length, null);
     if (tools.size < 60 || tools.has(name)) tools.set(name, pending);
     return publish(event, 'tool.start', { tool_id: id, name, args: { nativePreview: String(event.preview ?? '').slice(0, 8000), observation: 'Native SSE provides a preview, not full arguments' } });
    }
    case 'tool.completed': {
     const name = typeof event.tool === 'string' ? event.tool.slice(0, 100) : 'native tool';
     const pending = tools.get(name) ?? [];
     // Legacy SSE has no tool call ID. Never attribute a completion to one of
     // several concurrent same-name calls by guessing their finish order.
     const id = pending.length === 1 && pending[0] !== null ? pending.pop() : `native_${event.seq}_result`;
     const todos = name === 'todo_list' ? readTodos(event.preview) : undefined;
     const result = publish(event, 'tool.complete', { tool_id: id, name, is_error: event.error === true,
      result_text: String(event.preview ?? '').slice(0, 16000), ...(todos ? { todos } : {}) });
     value.tools.get(id).previewOnly = true;
     return result;
    }
    case 'message.delta': return publish(event, 'message.delta', { text: typeof event.delta === 'string' ? event.delta : '' });
    case 'reasoning.available': return publish(event, 'reasoning.delta', { text: typeof event.text === 'string' ? event.text : '' });
    case 'subagent.start': case 'subagent.complete':
     return publish(event, event.event, { subagent_id: event.subagent_id, goal: event.goal,
      model: event.model, parent_id: event.parent_id, status: event.status, summary: event.summary });
    case 'run.completed': case 'run.failed': case 'run.cancelled': {
     ended = true;
     const status = event.event.slice(4);
     const result = publish(event, 'message.complete', { status, is_error: status !== 'completed' });
     // Keep the native final answer for the isolated replay view, without
     // conflating it with a persisted transcript or declaring the plan done.
     value.finalOutput = typeof event.output === 'string' ? event.output.slice(0, 12000) : '';
     value.voiceFinal = event.event === 'run.completed' && event.completed === true && event.partial === false && event.interrupted === false
       && typeof event.output === 'string' && event.output.trim() && event.output.length <= 12000 ? event.output.trim() : undefined;
     return result;
    }
    default:
     // Consume sequence without manufacturing a prompt generation/control API.
     // Legacy approval cannot be answered through the canonical dialog contract.
     return publish(event, 'native.observation', {});
   }
  },
 };
}
function readTodos(preview) {
 if (typeof preview !== 'string' || preview.length > 16000) return;
 try {
  const parsed = JSON.parse(preview);
  if (!Array.isArray(parsed.todos)) return;
  return parsed.todos.slice(0, 100).filter(todo => todo && typeof todo === 'object').map(todo => ({
   id: String(todo.id ?? '').slice(0, 80), content: String(todo.content ?? '').slice(0, 300), status: String(todo.status ?? '').slice(0, 32),
  }));
 } catch { /* Native previews can be truncated; do not reconstruct an imaginary todo list. */ }
}
