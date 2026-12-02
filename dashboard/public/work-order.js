// What the Agents panel lists and in which order. Pure (no DOM, no imports) so it can be tested without a browser.
/** The main thread: what the agent itself is doing (its current turn, its own plan) and the dispatcher. Everything else (subagents) works for it. */
export const isMainThread = record => record?.source === 'turn' || record?.source === 'main' || record?.source === 'router';
// Stable: the main thread first, each group keeps the order the agent gave.
const mainFirst = list => [...list.filter(isMainThread), ...list.filter(record => !isMainThread(record))];
/** What is worth showing: active runs, and the newest finished ones (the agent may keep hundreds). The main thread always comes first
 * in its section. WHICH finished runs are shown is decided by recency (the agent lists the newest first); only their order changes. */
export function visibleWork(records, { finished = 3 } = {}) {
  const list = Array.isArray(records) ? records : [];
  const active = mainFirst(list.filter(record => record.state === 'active' || record.state === 'open'));
  const done = mainFirst(list.filter(record => record.state !== 'active' && record.state !== 'open').slice(0, finished));
  return { active, done, hidden: Math.max(0, list.length - active.length - done.length) };
}
