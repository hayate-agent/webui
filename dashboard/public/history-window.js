/** Bounded retained chat history in the browser (the DOM is virtualized
 * separately). The agent stays the source of truth, so anything dropped here
 * can be paged in again through the `before` cursor.
 *
 * - New messages at the end (live): the oldest are dropped and `before` moves
 *   to the oldest retained id, so "Load earlier" fetches exactly what was
 *   dropped (a page with cursor X returns ancestors of X).
 * - Older pages prepended by the user: the newest are dropped and the window is
 *   marked `detached`; the UI then offers "Jump to latest" instead of merging
 *   live messages across the gap.
 */
export const MAX_RETAINED_MESSAGES = 1000;

const parse = value => { if (value === undefined || value === null || value === '') return undefined; const number = typeof value === 'number' ? value : Number.isFinite(Number(value)) ? Number(value) : Date.parse(value); return Number.isFinite(number) && number > 0 ? number : undefined; };
/** The moment a message belongs at: when it was created (`order`), else its stored time (PI `timestamp`, Hayate `at`). */
export const timeOf = message => parse(message.order) ?? parse(message.timestamp) ?? parse(message.at);

/** Display order is time order. An agent may append a message you sent while it was working AFTER
 * results that were produced later than you typed it (a steering message lands behind the running tool);
 * the history then lists it below them. The reader wants it where it happened. The sort is stable, and a
 * message without a time takes the time of the one before it, so nothing without a time ever jumps. */
export function chronological(messages) {
 let last = -Infinity;
 const keyed = messages.map((message, index) => {
  const value = timeOf(message);
  if (value !== undefined) last = value;
  return { message, index, key: last };
 });
 let ordered = true;
 for (let i = 1; i < keyed.length; i++) if (keyed[i].key < keyed[i - 1].key) { ordered = false; break; }
 if (ordered) return messages;
 return keyed.sort((a, b) => a.key - b.key || a.index - b.index).map(item => item.message);
}

export function appendNewer(history, before, messages, max = MAX_RETAINED_MESSAGES) {
 const known = new Set(history.map(message => message.id));
 const updates = new Map(messages.map(message => [message.id, message]));
 // Retained history stays in APPEND order: the server pages in that order, so the cut and its cursor depend on it.
 // Only what is shown goes through chronological().
 const merged = [...history.map(message => updates.get(message.id) ?? message), ...messages.filter(message => !known.has(message.id))];
 if (merged.length <= max) return { history: merged, before };
 const kept = merged.slice(-max);
 return { history: kept, before: kept[0].id };
}

export function prependOlder(history, page, max = MAX_RETAINED_MESSAGES) {
 const existing = new Set(history.map(message => message.id));
 const merged = [...page.messages.filter(message => !existing.has(message.id)), ...history];
 if (merged.length <= max) return { history: merged, before: page.before, detached: false };
 return { history: merged.slice(0, max), before: page.before, detached: true };
}
