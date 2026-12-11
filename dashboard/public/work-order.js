// What the Agents panel lists and in which order. Pure (no DOM, no imports) so it can be tested without a browser.
/** Dispatcher and Worker runs are not Main, even when they belong to the same operator request. */
export const isMainThread = record => record?.source === 'turn' || record?.source === 'main';
// Stable: the main thread first, each group keeps the order the agent gave.
const mainFirst = list => [...list.filter(isMainThread), ...list.filter(record => !isMainThread(record))];
/** What is worth showing: active runs, and the newest finished ones (the agent may keep hundreds). The main thread always comes first
 * in its section. WHICH finished runs are shown is decided by recency (the agent lists the newest first); only their order changes. */
/** An order that is still open (the agent offers actions for it): its turn may have ended, the TASK has not. */
export const isOpenOrder = record => typeof record?.orderId === 'string' && Array.isArray(record.actions) && record.actions.length > 0;
/** The state a card shows: an open order is "open" even when the run it belongs to has finished (the runtime line says why it waits). */
export const cardState = record => record?.state !== 'active' && isOpenOrder(record) ? 'open' : record?.state;
/** Order tasks are plan items, not live calls. Even a confirmed active worker does not prove which plan item it is executing. */
export const stepState = (record, task) => {
  if (task?.state !== 'running') return task?.state;
  if ((record?.kind === 'order' || record?.kind === 'job')) return 'in-progress';
  // Older agents may put order controls on a run instead of sending a separate order.
  return isOpenOrder(record) && record.state !== 'active' && !record.actions.includes('stop') ? 'pending' : task.state;
};
/** Count live calls, never order plan items. */
export const summary = records => {
  const tasks = (Array.isArray(records) ? records : []).filter(record => !record.backgroundJob && record.kind !== 'order' && record.state === 'active').flatMap(record => record.tasks);
  const running = tasks.filter(task => task.state === 'running').length, done = tasks.filter(task => task.state === 'completed').length;
  return tasks.length ? `Tool calls: ${running} running · ${done}/${tasks.length} done` : '';
};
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
export const isLegacyChatOrder = record => record?.backgroundJob !== true && (record?.kind === 'order' || record?.source === 'order' || (record?.kind !== 'run' && typeof record?.orderId === 'string'));
const workerInProgress = record => record.source === 'worker' && ['active', 'queued', 'pending'].includes(record.state);
export const hasKinds = records => Array.isArray(records) && records.some(record => ['order', 'job', 'run'].includes(record?.kind));
export function panelSections(records, { finished = 3 } = {}) {
  const list = Array.isArray(records) ? records : [];
  if (!hasKinds(list)) { const { active, done, hidden } = visibleWork(list, { finished }); return { sections: [{ heading: 'Running', records: active }, { heading: 'Recently finished', records: done }], hidden, runs: list }; }
  const jobs = list.filter(record => record.backgroundJob === true);
  const runs = list.filter(record => !record.backgroundJob && !isLegacyChatOrder(record));
  const open = jobs.filter(record => !['ended', 'finished', 'stopped'].includes(record.jobState) && ['open', 'active'].includes(record.state));
  const closed = jobs.filter(record => !open.includes(record)).slice(0, finished);
  const work = visibleWork(runs.filter(record => !workerInProgress(record)), { finished });
  return { sections: [{ heading: 'Open jobs', records: open }, { heading: 'Recently finished jobs', records: closed },
    { heading: 'Main thread', records: work.active.filter(isMainThread) },
    { heading: 'Worker runs · background', records: runs.filter(workerInProgress) },
    { heading: 'Runs · running', records: work.active.filter(record => !isMainThread(record) && record.source !== 'worker') },
    { heading: 'Runs · recently finished', records: work.done }], hidden: work.hidden, runs };
}
/** The order a run worked on, linked by the ID the agent reports (`run.order`), never by matching texts. */
export const orderOfRun = (run, records) => typeof run?.order === 'string' && Array.isArray(records) ? records.find(record => record.backgroundJob === true && (record.jobId ?? record.orderId) === run.order) : undefined;
