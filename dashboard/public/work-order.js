// What the Agents panel lists and in which order. Pure (no DOM, no imports) so it can be tested without a browser.
/** The main thread: what the agent itself is doing (its current turn, its own plan) and the dispatcher. Everything else (subagents) works for it. */
export const isMainThread = record => record?.source === 'turn' || record?.source === 'main' || record?.source === 'router';
// Stable: the main thread first, each group keeps the order the agent gave.
const mainFirst = list => [...list.filter(isMainThread), ...list.filter(record => !isMainThread(record))];
/** What is worth showing: active runs, and the newest finished ones (the agent may keep hundreds). The main thread always comes first
 * in its section. WHICH finished runs are shown is decided by recency (the agent lists the newest first); only their order changes. */
/** An order that is still open (the agent offers actions for it): its turn may have ended, the TASK has not. */
export const isOpenOrder = record => typeof record?.orderId === 'string' && Array.isArray(record.actions) && record.actions.length > 0;
/** The state a card shows: an open order is "open" even when the run it belongs to has finished (the runtime line says why it waits). */
export const cardState = record => record?.state !== 'active' && isOpenOrder(record) ? 'open' : record?.state;
/** A step is only "running" while the order really runs. A paused/waiting order (no "stop" on offer) keeps no spinner: its step is pending. */
export const stepState = (record, task) => task?.state === 'running' && isOpenOrder(record) && record.state !== 'active' && !record.actions.includes('stop') ? 'pending' : task?.state;
export function visibleWork(records, { finished = 3 } = {}) {
  const list = Array.isArray(records) ? records : [];
  const isActive = record => cardState(record) === 'active' || cardState(record) === 'open';
  const active = mainFirst(list.filter(isActive));
  const done = mainFirst(list.filter(record => !isActive(record)).slice(0, finished));
  return { active, done, hidden: Math.max(0, list.length - active.length - done.length) };
}
