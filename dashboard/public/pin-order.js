// Pinned chats: pure helpers (no DOM, so node tests can import them). A pinned chat is `chat:<agent>:<id>`; the operator's list order is the order in the sidebar.
export const MAX_PINNED = 200;
export const PIN_KEY = /^chat:[^\s:]{1,200}:\S{1,200}$/;
export const pinKey = (agentId, id) => `chat:${agentId ?? 'local'}:${id}`;
/** The chats of ONE agent that are pinned, in the operator's order. Pinned chats that no longer exist (or are hidden) are left out; the list is not changed. */
export function pinnedOf(pinned, agentId, streams) {
  const byKey = new Map(streams.map(stream => [pinKey(agentId, stream.id), stream]));
  return pinned.flatMap(key => byKey.has(key) ? [byKey.get(key)] : []);
}
/** The chats that are NOT pinned (they keep the order they came in). */
export const unpinnedOf = (pinned, agentId, streams) => { const set = new Set(pinned); return streams.filter(stream => !set.has(pinKey(agentId, stream.id))); };
/** Same patch semantics as the server (`pin` adds last, `unpin` removes, `move` puts one in front of another, before null = last). */
export function applyPins(pinned, patch) {
  let next = [...pinned];
  if (patch.unpin) { const gone = new Set(patch.unpin); next = next.filter(key => !gone.has(key)); }
  for (const key of patch.pin ?? []) if (!next.includes(key)) next.push(key);
  if (patch.move && next.includes(patch.move.key) && (patch.move.before === null || next.includes(patch.move.before)) && patch.move.before !== patch.move.key) {
    next = next.filter(key => key !== patch.move.key); next.splice(patch.move.before === null ? next.length : next.indexOf(patch.move.before), 0, patch.move.key);
  }
  return next.slice(0, MAX_PINNED);
}
/** Where a drop at vertical position `y` lands among the rows `rects` ({key, top, bottom}) of the pinned list: the key to go IN FRONT OF (null = last). */
export function dropBefore(rects, y, dragged) {
  for (const rect of rects) if (rect.key !== dragged && y < (rect.top + rect.bottom) / 2) return rect.key;
  return null;
}
/** The patch that moves `dragged` to the place `before` (a no-op when it already stands there). */
export function movePatch(pinned, dragged, before) {
  if (!pinned.includes(dragged) || before === dragged) return undefined;
  const rest = pinned.filter(key => key !== dragged), at = before === null ? rest.length : rest.indexOf(before);
  if (at < 0) return undefined;
  if (pinned.indexOf(dragged) === at) return undefined;
  return { move: { key: dragged, before } };
}
/** Keyboard/menu moves: one place up or down. */
export function stepPatch(pinned, key, direction) {
  const index = pinned.indexOf(key); if (index < 0) return undefined;
  if (direction < 0) return index === 0 ? undefined : { move: { key, before: pinned[index - 1] } };
  return index === pinned.length - 1 ? undefined : { move: { key, before: pinned[index + 2] ?? null } };
}
