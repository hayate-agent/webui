/** The tool calls of the CURRENT (or last) turn of each PI session, for the Agents panel: one step per call (name + short hint of its
 * first text argument, state). The same shape the Hayate agents give, so both kinds of agent look alike in the panel. Display only:
 * bounded (MAX_CALLS per session, MAX_SESSIONS sessions), the hint is cut and control characters are removed; nothing is persisted and
 * nothing here starts or stops anything. A new turn replaces the list; the end of a turn leaves nothing "running". */
const MAX_CALLS = 60, MAX_SESSIONS = 64, MAX_NAME = 80, MAX_HINT = 80;
/** What a step keeps for the detail view: what it was asked (command / arguments) and what it answered, both clipped. */
const MAX_INPUT = 4000, MAX_OUTPUT = 12000;
const keepText = (value, length) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, length);
/** The text of a tool result (PI: `{ content: [{ type: 'text', text }] }`); images and other blocks are not text. */
const resultText = result => typeof result === 'string' ? result : Array.isArray(result?.content) ? result.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
const inputText = args => args && typeof args === 'object' ? (typeof args.command === 'string' ? args.command : JSON.stringify(args) ?? '') : String(args ?? '');
const BLOCKED = new Set(['__proto__', 'constructor', 'prototype']);
const clean = (value, length) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length);

/** A step read from the persisted session (what the file holds: the call and its result) in the same shape as a step of the live turn. */
export function stepFromRecords({ call, result } = {}) {
  if (!call && !result) return undefined;
  const name = clean(call?.name, MAX_NAME) || 'tool', first = call?.arguments && typeof call.arguments === 'object' ? Object.values(call.arguments).find(item => typeof item === 'string' && item.trim()) : undefined;
  const text = resultText(result), id = '';
  return { id, label: first ? `${name}: ${clean(first, MAX_HINT)}` : name, state: !result ? 'running' : result.isError ? 'failed' : 'completed',
    input: keepText(inputText(call?.arguments), MAX_INPUT), output: keepText(text, MAX_OUTPUT), truncated: text.length > MAX_OUTPUT };
}
export function createToolRun() {
  const runs = new Map();   // sessionId -> { turn: number, calls: [{ id, name, hint, state }], ended: boolean, at: number, model?: string, reasoning?: string }
  const run = id => runs.get(id);
  const open = id => {
    let current = runs.get(id);
    if (!current || current.ended) {
      if (!current && runs.size >= MAX_SESSIONS) runs.delete(runs.keys().next().value);
      runs.delete(id); current = { calls: [], ended: false, at: Date.now() }; runs.set(id, current);
    }
    return current;
  };
  return {
    /** Feed every native event of a session. */
    note(sessionId, event) {
      if (typeof sessionId !== 'string' || !event) return;
      if (event.type === 'agent_start') { runs.delete(sessionId); open(sessionId); return; }
      if (event.type === 'agent_settled') {
        const current = run(sessionId); if (!current) return;
        for (const call of current.calls) if (call.state === 'running') call.state = 'completed';
        current.ended = true; current.at = Date.now(); return;
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        // The model and reasoning the turn runs with: what its newest answer reports (a switch mid-turn shows from then on).
        const current = run(sessionId), message = event.message;
        if (current && !current.ended && typeof message.model === 'string' && message.model) {
          current.model = clean(message.provider ? `${message.provider}/${message.model}` : message.model, 120);
          current.reasoning = typeof message.thinkingLevel === 'string' ? clean(message.thinkingLevel, 16) : undefined;
        }
        return;
      }
      if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return;
      const name = clean(event.toolName, MAX_NAME);
      if (!name || BLOCKED.has(name)) return;
      const current = open(sessionId), id = clean(event.toolCallId, 80) || `c${current.calls.length}-${name}`;
      if (event.type === 'tool_execution_start') {
        const first = event.args && typeof event.args === 'object' ? Object.values(event.args).find(item => typeof item === 'string' && item.trim()) : undefined;
        current.calls.push({ id, name, hint: first ? clean(first, MAX_HINT) : '', state: 'running', input: keepText(inputText(event.args), MAX_INPUT) });
        if (current.calls.length > MAX_CALLS) current.calls.splice(0, current.calls.length - MAX_CALLS);
      } else {
        const call = current.calls.findLast(item => item.id === id);
        if (call) { call.state = event.isError ? 'failed' : 'completed'; const text = resultText(event.result); call.output = keepText(text, MAX_OUTPUT); call.truncated = text.length > MAX_OUTPUT; }
      }
      current.at = Date.now();
    },
    forget(sessionId) { runs.delete(sessionId); },
    /** One step of the turn with what it was asked and what it answered, or undefined (unknown session or step). */
    step(sessionId, id) {
      const call = run(sessionId)?.calls.findLast(item => item.id === id);
      return call ? { id: call.id, label: call.hint ? `${call.name}: ${call.hint}` : call.name, state: call.state, input: call.input ?? '', output: call.output ?? '', truncated: call.truncated === true } : undefined;
    },
    /** The run as a work record, or undefined when the session made no call. `live`: the turn is still running. */
    record(sessionId, { connected = true } = {}) {
      const current = run(sessionId);
      if (!current?.calls.length) return undefined;
      // A session whose PI is gone (restart, crash) never reports the end of its turn: its open calls are interrupted, not "running" forever.
      const lost = !connected && !current.ended;
      const shown = current.calls.slice(-MAX_CALLS).map(call => lost && call.state === 'running' ? { ...call, state: 'failed' } : call);
      return { id: 'tools', source: 'turn', state: current.ended || lost ? 'returned' : 'active', updatedAt: current.at, hiddenTasks: current.calls.length - shown.length,
        ...(current.model ? { model: current.model, ...(current.reasoning ? { reasoning: current.reasoning } : {}) } : {}),
        tasks: shown.map(call => ({ id: call.id, label: call.hint ? `${call.name}: ${call.hint}` : call.name, state: call.state })) };
    },
  };
}
