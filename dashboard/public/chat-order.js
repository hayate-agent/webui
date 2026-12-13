// Order of the chats in the sidebar, per agent: pure helpers (no DOM, so node tests can import them).
// - `sort`: how the chats of one agent are ordered. `activity` (latest activity first) is the default and is not stored.
// - `custom`: the operator's own order, put by drag and drop. Chats that are not in the list yet come after it, newest first.
// - dormant: a chat whose last activity is at least N hours back rests in its own area (nothing is removed). N is a central default with
//   an override per agent; 0 means never.
// Everything lives in the operator's server-side preferences (sort / order / dormant), so it is the same on every device.
export const SORT_MODES = [
  { value: 'activity', label: 'Latest activity', help: 'Chats with the newest activity first' },
  { value: 'activity-oldest', label: 'Oldest activity', help: 'Chats with the oldest activity first' },
  { value: 'newest', label: 'Newest first', help: 'Newest chats first (by creation)' },
  { value: 'oldest', label: 'Oldest first', help: 'Oldest chats first (by creation)' },
  { value: 'custom', label: 'Custom', help: 'Your own order: drag chats into place' },
];
export const DEFAULT_SORT = 'activity', DEFAULT_DORMANT_HOURS = 24, MAX_DORMANT_HOURS = 24 * 365, MAX_ORDER = 2000;
export const chatKey = (agentId, id) => `chat:${agentId ?? 'local'}:${id}`;
const HOUR = 3600 * 1000, MIN_PLAUSIBLE_TIME = 1e12; // September 2001 in ms; chat times are far later

export const sortOf = (prefs, agentId) => { const mode = prefs?.sort?.[agentId ?? 'local']; return SORT_MODES.some(item => item.value === mode) ? mode : DEFAULT_SORT; };
export const customOrderOf = (prefs, agentId) => Array.isArray(prefs?.order?.[agentId ?? 'local']) ? prefs.order[agentId ?? 'local'] : [];

const created = stream => Number.isFinite(stream.createdAt) ? stream.createdAt : Number.isFinite(stream.updatedAt) ? stream.updatedAt : 0;
/** Last activity of a chat (ms). A chat with no time at all counts as the oldest. */
export const activityOf = stream => Number.isFinite(stream.updatedAt) ? stream.updatedAt : created(stream);
const byId = (a, b) => String(a.id).localeCompare(String(b.id));

/** The comparison of one mode. `custom` is handled by `sortChats` (it needs the stored list). */
export function comparator(mode) {
  switch (mode) {
    case 'activity-oldest': return (a, b) => activityOf(a) - activityOf(b) || byId(a, b);
    case 'newest': return (a, b) => created(b) - created(a) || byId(a, b);
    case 'oldest': return (a, b) => created(a) - created(b) || byId(a, b);
    default: return (a, b) => activityOf(b) - activityOf(a) || byId(a, b);
  }
}

/** `streams` of ONE agent in the order of `mode`. For `custom`, `order` is the stored list of chat keys. Pure: never mutates the input. */
export function sortChats(streams, mode, { agentId, order = [] } = {}) {
  if (mode !== 'custom') return [...streams].sort(comparator(mode));
  const rank = new Map(order.map((key, index) => [key, index]));
  const own = [], rest = [];
  for (const stream of streams) (rank.has(chatKey(agentId, stream.id)) ? own : rest).push(stream);
  own.sort((a, b) => rank.get(chatKey(agentId, a.id)) - rank.get(chatKey(agentId, b.id)));
  return [...own, ...rest.sort(comparator('newest'))];
}

/** Hours after which a chat of this agent rests: its own value, else the central default. 0 = never. */
export function dormantHours(prefs, agentId) {
  const own = prefs?.dormant?.agents?.[agentId ?? 'local'], central = prefs?.dormant?.hours;
  const value = Number.isSafeInteger(own) ? own : Number.isSafeInteger(central) ? central : DEFAULT_DORMANT_HOURS;
  return Math.min(Math.max(value, 0), MAX_DORMANT_HOURS);
}
export const hasOwnDormant = (prefs, agentId) => Number.isSafeInteger(prefs?.dormant?.agents?.[agentId ?? 'local']);

/** Is the chat dormant? Never for 0 hours, never for the open chat or a chat that is working or has unread news (the caller says so via `keep`). */
export function isDormant(stream, hours, now = Date.now(), keep = false) {
  if (!hours || keep || stream.busy || stream.unread) return false;
  const at = activityOf(stream);
  // Only a plausible time in milliseconds proves silence: an agent that reports seconds (or nothing) must not make every chat rest.
  return at >= MIN_PLAUSIBLE_TIME && now - at >= hours * HOUR;
}
/** Splits already sorted chats into the ones in use and the dormant ones (each keeps its order). */
export function splitDormant(streams, hours, { now = Date.now(), keep = () => false } = {}) {
  const active = [], dormant = [];
  for (const stream of streams) (isDormant(stream, hours, now, keep(stream)) ? dormant : active).push(stream);
  return { active, dormant };
}

/** The time at which a currently active chat becomes dormant (to re-draw the list then), or undefined. */
export function nextDormantAt(streams, hours, now = Date.now()) {
  if (!hours) return undefined;
  let next;
  for (const stream of streams) { const at = activityOf(stream); if (at >= MIN_PLAUSIBLE_TIME && !isDormant(stream, hours, now)) { const due = at + hours * HOUR; if (due > now && (next === undefined || due < next)) next = due; } }
  return next;
}

/** The whole custom order after dropping `dragged` in front of `before` (null = last) among the shown chats `shownKeys`.
 *  Chats of the agent that are not shown (filtered, dormant, pinned) keep their stored place relative to each other, after the shown ones. */
export function reorder(shownKeys, dragged, before, stored = []) {
  if (!shownKeys.includes(dragged) || before === dragged) return undefined;
  const rest = shownKeys.filter(key => key !== dragged), at = before === null ? rest.length : rest.indexOf(before);
  if (at < 0) return undefined;
  rest.splice(at, 0, dragged);
  if (rest.every((key, index) => key === shownKeys[index])) return undefined;
  const shown = new Set(shownKeys);
  return [...rest, ...stored.filter(key => !shown.has(key))].slice(0, MAX_ORDER);
}

/** Hours as the operator types them in the settings: whole numbers 0…8760, nothing else. */
export function parseHours(text) {
  const value = String(text ?? '').trim();
  if (!/^\d{1,4}$/.test(value)) return undefined;
  const hours = Number(value);
  return hours <= MAX_DORMANT_HOURS ? hours : undefined;
}
