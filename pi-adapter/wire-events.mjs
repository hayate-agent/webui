/** Display projections only. Native history remains authoritative and is never mutated.
 * Bound before JSON.stringify: image data, tool details and cumulative messages
 * must not turn a token notification into a multi-megabyte control frame. */
/** Only these RPC UI requests wait for an answer. notify / setStatus / setWidget / setTitle / set_editor_text carry an id too, but nobody can answer them. */
export const DIALOG_METHODS = ['select', 'confirm', 'input', 'editor'];
export const isAnswerableDialog = event => !!event && typeof event === 'object' && DIALOG_METHODS.includes(event.method) && typeof event.id === 'string';
export function displayEvent(event) {
 const seen = new WeakSet(); let remaining = 12000, nodes = 512;
 const visit = (value, depth = 0) => {
  if (--nodes < 0) return undefined;
  if (typeof value === 'string') { const take = Math.max(0, Math.min(remaining, 4000)); remaining -= Math.min(take, value.length); return value.slice(0, take); }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (!value || typeof value !== 'object' || depth > 7 || remaining <= 0 || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 32).map(item => visit(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value).slice(0, 48)) {
   if (key.length > 200 || ['__proto__', 'constructor', 'prototype', 'data', 'partial', 'details', 'structuredContent'].includes(key)) continue;
   const item = visit(value[key], depth + 1); if (item !== undefined) out[key] = item;
  }
  return out;
 };
 // Put identity, status and deltas ahead of optional result previews.
 const ordered = {};
 for (const key of ['type', 'toolCallId', 'toolName', 'isError', 'durationMs', 'id', 'method', 'assistantMessageEvent', 'args', 'message', 'result']) if (event?.[key] !== undefined) ordered[key] = event[key];
 for (const key of Object.keys(event ?? {}).slice(0, 48)) if (!(key in ordered) && !['__proto__', 'constructor', 'prototype'].includes(key)) ordered[key] = event[key];
 return visit(ordered);
}

/** Discard one oversized line, not the connection/process. Memory is bounded even
 * if the producer never sends a newline. Control responses lost this way remain
 * outcome-unknown; callers must never replay a mutation automatically. */
export function lineReader({ maxBytes, onRecord, onDiscard = () => {}, onInvalid = () => {} }) {
 let buffer = '', bytes = 0, dropping = false;
 return text => {
  let start = 0;
  while (start < text.length) {
   const end = text.indexOf('\n', start), part = text.slice(start, end < 0 ? text.length : end);
   if (!dropping) {
    bytes += Buffer.byteLength(part);
    if (bytes > maxBytes) { buffer = ''; dropping = true; onDiscard(); }
    else buffer += part;
   }
   if (end < 0) break;
   if (!dropping && buffer.trim()) {
    try { const value = JSON.parse(buffer); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(); onRecord(value); }
    catch { onInvalid(); }
   }
   buffer = ''; bytes = 0; dropping = false; start = end + 1;
  }
 };
}
