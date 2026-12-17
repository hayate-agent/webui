import { messageStatusBadge } from './message-status.js';

/** Client-side streaming state (protocol stream-delta-v1).
 *
 * A conversation view starts from one bounded GET page carrying
 * `stream: { epoch, seq }`. Afterwards only small envelopes are applied, in strict
 * per-session order. Gaps are repaired with `changes(since)`; a lost window or a
 * restarted producer (`epoch` changed) leads to exactly one bounded page reload.
 * This module never sends mutations and never replays anything.
 */
const MAX_THINKING = 12000;
/** The agent's silent-turn token is control, not an answer: never shown, also not when an older agent leaves several
 * of them (or one stuck to a previous answer) in its live preview. */
export function visibleLiveText(text) {
 return typeof text === 'string' ? text.replace(/NO_REPLY/g, '').trim() ? text.replace(/(?:\s*NO_REPLY\s*)+/g, ' ').trim() : '' : '';
}

/** How long a finished answer waits for its durable entry before it is dropped (the entry normally follows within seconds; a lost one is repaired by the next read). */
export const ENDED_HOLD_MS = 20000;

export function createStreamState({ fetchChanges, reload, onUpdate = () => {}, onError = () => {}, onMaintenance = () => {}, now = Date.now, timers = globalThis }) {
 let endedTimer, view, repairing = false, repairAgain = false, queued = [];
 const touch = () => onUpdate(view);
 function apply(envelope) {
  const data = envelope.data ?? {};
  switch (envelope.kind) {
   case 'text.delta':
    // Text that follows an ended message is the NEXT message: it replaces the ended one (still shown until its durable entry arrived).
    if (view.activity.ended) { view.activity.text = ''; delete view.activity.textAt; view.activity.ended = false; }
    if (!view.activity.text && Number.isFinite(data.at) && data.at > 0) view.activity.textAt = data.at;
    view.activity.text = (view.activity.text + (data.delta ?? '')).slice(0, 4 * 1024 * 1024); view.activity.busy = true; break;
   case 'thinking.delta': view.activity.thinking = (view.activity.thinking + (data.delta ?? '')).slice(-MAX_THINKING); view.activity.busy = true; break;
   case 'command.status': {
    if (typeof data.runId !== 'string' || typeof data.command !== 'string' || !Number.isSafeInteger(data.seq)) break;
    const old = view.commands.find(row => row.runId === data.runId);
    if (old && (old.seq >= data.seq || old.command !== data.command || ['completed','failed','cancelled','blocked','unknown'].includes(old.state))) break;
    view.commands = [...view.commands.filter(row => row !== old),data];
    if (view.commands.length > 12) {
     const index = view.commands.findIndex(row => row !== data && ['completed','failed','cancelled','blocked','unknown'].includes(row.state));
     view.commands.splice(Math.max(0,index),1);
    }
    break;
   }
   case 'tool.status': {
    const tools = view.activity.executions; const index = tools.findIndex(tool => tool.id === data.id);
    const next = { ...(index >= 0 ? tools[index] : {}), ...data };
    // The producer sends no start time; PI shows `Elapsed` while a tool runs, so the
    // viewer stamps first sight and derives `Took` when the producer sent no duration.
    if (next.startedAt === undefined) next.startedAt = now();
    if (next.status !== 'running' && !Number.isFinite(next.durationMs)) next.durationMs = Math.max(0, now() - next.startedAt);
    if (index >= 0) tools[index] = next; else tools.push(next);
    if (tools.length > 12) tools.splice(0, tools.length - 12);
    view.activity.busy = true; break;
   }
   case 'turn.status':
    view.activity.busy = data.busy === true; view.activity.waiting = data.waiting ?? null;
    if (Object.hasOwn(data, 'controlRef')) view.controlRef = data.controlRef;
    // The turn ends right after the last message.end, usually BEFORE the durable entry of the answer: a finished answer waits for it (bounded).
    if (!data.busy) { if (!view.activity.ended) { view.activity.text = ''; delete view.activity.textAt; } view.activity.thinking = ''; view.activity.executions = []; view.dialogs = []; }
    break;
   case 'maintenance.status': onMaintenance(data); break;
   case 'message.end':
    view.activity.thinking = '';
    // The durable entry of an ANSWER is written asynchronously and arrives later (seconds, on a busy agent): until then the finished text
    // stays where it is. Clearing it here made the answer vanish and come back a few seconds later. It goes away when its entry arrives, when
    // the next text starts, or when the turn ends. Anything else (tool result, user row) leaves no text.
    if (data.role === 'assistant' && view.activity.text) {
     view.activity.ended = true;
     const target = view; timers.clearTimeout(endedTimer);
     endedTimer = timers.setTimeout(() => { if (view === target && target.activity.ended) { target.activity.text = ''; delete target.activity.textAt; target.activity.ended = false; touch(); } }, ENDED_HOLD_MS);
     endedTimer?.unref?.();
    }
    else { view.activity.text = ''; delete view.activity.textAt; view.activity.ended = false; }
    break;
   case 'entry.appended': {
    const message = data.message; if (!message?.id) break;
    const index = view.messages.findIndex(item => item.id === message.id);
    if (index >= 0) view.messages[index] = message; else view.messages.push(message);
    view.historyRevision++;
    if (view.messages.length > 256) view.messages.splice(0, view.messages.length - 256);
    // A commentary append follows message.end and an asynchronous durable write.
    // New text may have streamed meanwhile; progress/notice entries do not own it.
    if (message.role === 'assistant' && !data.preserveLive && !message.progress && !message.notice) { view.activity.text = ''; delete view.activity.textAt; view.activity.ended = false; view.activity.thinking = ''; }
    // A commentary that was made durable replaces the ended text it came from (same words), never newer text.
    else if (message.role === 'assistant' && view.activity.ended && String(message.text ?? '').trim() === view.activity.text.trim()) { view.activity.text = ''; delete view.activity.textAt; view.activity.ended = false; }
    break;
   }
   case 'message.status': {
    if (!messageStatusBadge(data.status) || typeof data.messageId !== 'string') break;
    const index = view.messages.findIndex(item => item.id === data.messageId && item.role === 'user');
    if (index >= 0) { view.messages[index] = { ...view.messages[index], accepted: true, deliveryStatus: data.status }; view.historyRevision++; }
    break;
   }
   case 'usage.update': if (data.usage && typeof data.usage === 'object') view.usage = data.usage; break;
   case 'session.info': view.title = data.name ?? view.title; break;
   case 'dialog.open': if (data.dialog?.id && ['select', 'confirm', 'input', 'editor'].includes(data.dialog.method)) { view.dialogs = [...view.dialogs.filter(item => item.id !== data.dialog.id), data.dialog].slice(-8); } break;
   case 'dialog.closed': view.dialogs = view.dialogs.filter(item => item.id !== data.id); break;
   case 'history.reset': return 'reset';
   default: break;
  }
  return 'applied';
 }
 async function repair() {
  if (!view) return;
  if (repairing) { repairAgain = true; return; }
  repairing = true;
  const target = view;
  try {
   // Bounded: after a few rounds without closing the gap, reload one page.
   for (let rounds = 0; view === target; rounds++) {
    if (rounds >= 8) { queued = []; await reload(); return; }
    repairAgain = false;
    const before = target.seq;
    const result = await fetchChanges(target.session, target.seq, target.epoch);
    if (view !== target) return;
    if (result.reset || result.epoch !== target.epoch) { queued = []; await reload(); return; }
    for (const envelope of result.events ?? []) if (envelope.seq === target.seq + 1) { if (apply(envelope) === 'reset') { queued = []; await reload(); return; } target.seq = envelope.seq; }
    drain();
    touch();
    // Continue while the producer has more, a new repair was requested during
    // this round, or a queued event still leaves a gap. Otherwise done.
    if (!result.more && !repairAgain && !queued.length) break;
    if (!result.more && target.seq === before && !repairAgain) { queued = []; await reload(); return; }
   }
  } catch (error) { onError(error); }
  finally { repairing = false; }
 }
 function drain() {
  queued.sort((a, b) => a.seq - b.seq);
  while (queued.length && queued[0].seq <= view.seq + 1) {
   const envelope = queued.shift();
   if (envelope.seq <= view.seq) continue;
   if (apply(envelope) === 'reset') { queued = []; void reload(); return; }
   view.seq = envelope.seq;
  }
 }
 return {
  /** Starts from a GET page. Returns the normalized view object (mutated in place). */
  reset(session, page) {
   queued = []; timers.clearTimeout(endedTimer);
   // historyRevision counts every change of `messages` (a new view starts a new count): a frame with the same view and revision changed only live state.
   view = { session, commands:Array.isArray(page.commands) ? page.commands.slice(-12).filter(row => typeof row?.runId === 'string') : [], epoch: page.stream?.epoch, seq: page.stream?.seq ?? 0, title: page.title, messages: [...(page.messages ?? [])], historyRevision: 0, usage: page.usage, dialogs: [...(page.dialogs ?? [])].slice(-8),
    activity: { busy: !!(page.busy && !page.busyUnknown), text: page.liveText ?? page.activity?.text ?? '', textAt: page.activity?.textAt, thinking: page.liveThinking ?? page.activity?.thinking ?? '', executions: [...(page.liveTools ?? page.activity?.executions ?? [])].map(tool => tool.status === 'running' && tool.startedAt === undefined ? { ...tool, startedAt: tool.durationMs !== undefined ? now() - tool.durationMs : now() } : tool), waiting: null } };
   return view;
  },
  get view() { return view; },
  get streaming() { return !!view?.epoch; },
  /** Applies one pushed envelope. Returns true when the view changed. */
  receive(envelope) {
   if (!view || !view.epoch || envelope?.session !== view.session) return false;
   if (envelope.epoch !== view.epoch) { void reload(); return false; }
   if (envelope.seq <= view.seq) return false;
   if (envelope.seq > view.seq + 1) { if (queued.length < 512) queued.push(envelope); void repair(); return false; }
   if (apply(envelope) === 'reset') { void reload(); return false; }
   view.seq = envelope.seq; drain(); touch(); return true;
  },
  /** After reconnecting: fetch only what was missed. */
  resync() { return repair(); },
  clear() { timers.clearTimeout(endedTimer); view = undefined; queued = []; },
 };
}
