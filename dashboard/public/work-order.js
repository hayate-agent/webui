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
/** Agents that mark every record with `kind` ('order' = the operator's request with its plan, 'run' = one turn the agent actually executed)
 * get two separate areas: orders (open, then the newest closed ones) and runs (running, then recently finished). Older agents send no
 * `kind`: they keep the one mixed list. `runs` is what "+N older" lists (runs only, never orders). */
export const hasKinds = records => Array.isArray(records) && records.some(record => record?.kind === 'order' || record?.kind === 'run');
export function panelSections(records, { finished = 3 } = {}) {
  const list = Array.isArray(records) ? records : [];
  if (!hasKinds(list)) { const { active, done, hidden } = visibleWork(list, { finished }); return { sections: [{ heading: 'Running', records: active }, { heading: 'Recently finished', records: done }], hidden, runs: list }; }
  const orders = list.filter(record => record?.kind === 'order'), runs = list.filter(record => record?.kind !== 'order');
  const open = orders.filter(record => record.state === 'open' || isOpenOrder(record)), closed = orders.filter(record => !open.includes(record)).slice(0, finished);
  const work = visibleWork(runs, { finished });
  return { sections: [{ heading: 'Orders', records: [...open, ...closed] }, { heading: 'Runs · running', records: work.active }, { heading: 'Runs · recently finished', records: work.done }],
    hidden: work.hidden, runs };
}
/** The order a run worked on, linked by the ID the agent reports (`run.order`), never by matching texts. */
export const orderOfRun = (run, records) => typeof run?.order === 'string' && Array.isArray(records) ? records.find(record => record?.kind === 'order' && record.orderId === run.order) : undefined;
