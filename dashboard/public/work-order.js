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
/** Only what the Agents tab lists counts: Main plus Dispatcher/Worker runs. Job runs belong to the Jobs tab, so the header never counts a call the panel below does not show. */
export const shownInAgents = record => !record?.backgroundJob && record?.source !== 'job-run' && record?.kind !== 'order';
const currentRuns = records => {
  const list = (Array.isArray(records) ? records : []).filter(shownInAgents);
  const older = new Set(dispatchChecklists(list).flatMap(group => group.steps.flatMap(step => step.attempts.filter(run => run !== step.record))));
  return list.filter(run => !older.has(run));
};
export const summary = records => {
  const tasks = currentRuns(records).filter(record => record.state === 'active').flatMap(record => Array.isArray(record.tasks) ? record.tasks : []);
  const running = tasks.filter(task => task.state === 'running').length, done = tasks.filter(task => task.state === 'completed').length;
  return tasks.length ? `Tool calls: ${running} running · ${done}/${tasks.length} done` : '';
};
/** The header text of the panel: it counts what the open tab lists. Agents = live Main/Dispatcher/Worker runs (tool calls, else the number of runs), never background jobs or their runs; Jobs = open jobs. */
export function headerCount(records, tab = 'agents') {
  const list = Array.isArray(records) ? records : [];
  if (tab === 'jobs') { const open = list.filter(record => record.backgroundJob === true && ['open', 'active'].includes(record.state) && !['ended', 'finished', 'stopped'].includes(record.jobState)).length; return open ? `${open} open` : ''; }
  const runs = currentRuns(list).filter(record => ['active', 'queued', 'pending'].includes(record.state)).length;
  return summary(list) || (runs ? `${runs} active` : '');
}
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

/** Model name for display: the last path segment, without a provider prefix (`anthropic/claude-haiku-5-5` -> `claude-haiku-5-5`). */
const shortModel = model => typeof model === 'string' && model ? model.split('/').at(-1) : '';
const ROLES = new Set(['simple', 'medium', 'high']);
/** The Dispatcher sub-tasks of ONE dispatch as a checklist: each worker run that names a step and a complexity role (the agent reports both)
 * is one item "role · model", ordered by step number. The routing (classifier) run is not a sub-task. Records without a dispatch or without
 * step metadata (older agents, the plain worker strategy) are not grouped: they keep their own card. */
export function parallelActivity(records) {
  const active = records.filter(r => r.source === 'worker' && r.state === 'active' && r.dispatchId && !r.backgroundJob);
  const count = new Set(active.map(r => r.dispatchId)).size;
  return count > 1 ? `${count} parallel dispatches · ${active.length} active workers` : '';
}

export function dispatchChecklists(records) {
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.source !== 'worker' || typeof record.dispatchId !== 'string' || !ROLES.has(record.role) || !Number.isSafeInteger(record.step)) continue;
    const group = groups.get(record.dispatchId) ?? []; groups.set(record.dispatchId, group);
    const known = group.find(item => item.step === record.step);
    // A step that was retried or escalated keeps one line: the newest attempt (the agent lists the newest first). Older attempts
    // are still part of the checklist (`attempts`), so they are not shown again as loose cards.
    const entry = { id: record.id, step: record.step, role: record.role, model: shortModel(record.model), state: record.state, record };
    if (!known) { group.push({ ...entry, attempts: [record] }); continue; }
    known.attempts.push(record);
    // The newest attempt by its own time, independent of the list order of the adapter; a live attempt always wins.
    const live = item => ['active', 'queued', 'pending'].includes(item.state), time = item => Number.isFinite(item.updatedAt) ? item.updatedAt : 0;
    if ((live(record) && !live(known.record)) || (live(record) === live(known.record) && time(record) > time(known.record))) Object.assign(known, entry);
  }
  return [...groups].map(([dispatchId, steps]) => withPlan(dispatchId, steps, records));
}
const PLAN_STATES = { done: 'returned', running: 'active', pending: 'pending', gap: 'failed' };
const planText = (value, n) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, n) : '';
/** Adds what the Dispatcher planned (newer agents send `dispatchPlan` once per dispatch): the title, sequential or parallel, what each
 * step does, and the steps that have no run yet, so the operator sees the whole plan and can judge the chosen roles before they run. */
function withPlan(dispatchId, steps, records) {
  const source = records.filter(record => record?.dispatchId === dispatchId && record.dispatchPlan && Array.isArray(record.dispatchPlan.steps))
    .sort((a, b) => (Number.isFinite(b.updatedAt) ? b.updatedAt : 0) - (Number.isFinite(a.updatedAt) ? a.updatedAt : 0))[0]?.dispatchPlan;
  for (const step of steps) {
    const title = planText(step.record.stepTitle, 300); if (title) step.title = title;
    if (Number.isSafeInteger(step.record.stepIndex)) step.index = step.record.stepIndex;
    if (step.record.parallel === true) step.parallel = true;
  }
  const earlier = Number.isSafeInteger(source?.completedEarlier) && source.completedEarlier > 0 ? { completedEarlier: source.completedEarlier } : {};
  const plan = source && ['sequential', 'parallel'].includes(source.mode) ? { title: planText(source.title, 160), mode: source.mode, ...earlier } : undefined;
  if (plan) for (const item of source.steps.slice(0, 20)) {
    if (!item || !Number.isSafeInteger(item.id) || !ROLES.has(item.role)) continue;
    const known = steps.find(step => step.step === item.id);
    const index = Number.isSafeInteger(item.index) ? item.index : item.id, title = planText(item.title, 300);
    if (known) { known.title ??= title || undefined; known.index ??= index; if (plan.mode === 'parallel') known.parallel = true; continue; }
    // Planned but not started: no run, no model yet; the role is the Dispatcher's choice.
    steps.push({ id: `plan-${dispatchId}-${item.id}`, step: item.id, index, role: item.role, model: '', state: PLAN_STATES[item.state] ?? 'pending',
      title: title || undefined, planned: true, attempts: [], ...(plan.mode === 'parallel' ? { parallel: true } : {}) });
  }
  const order = step => Number.isSafeInteger(step.index) ? step.index : step.step;
  return { dispatchId, ...(plan ? { plan } : {}), steps: steps.sort((a, b) => order(a) - order(b)) };
}
/** "simple · claude-haiku-5-5", or only the role while the model is not known yet. */
export const stepLabel = step => [step?.role, step?.model].filter(Boolean).join(' · ');
