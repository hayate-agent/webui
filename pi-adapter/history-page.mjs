import { VOICE_INPUT } from './voice-turn.mjs';

// A page is projected inside the owning process, before socket serialization.
// Tool arguments stay structured (clipped strings), so clients render `command`/`path`
// like the PI TUI instead of a JSON blob.
export function boundedArguments(args) {
 if (!args || typeof args !== 'object' || Array.isArray(args)) return { preview: String(JSON.stringify(args ?? {})).slice(0, 1000) };
 const keys = ['command', 'path', 'file_path', 'pattern', 'query', 'url'];
 const entries = Object.entries(args).sort(([a], [b]) => (keys.includes(a) ? 0 : 1) - (keys.includes(b) ? 0 : 1));
 return Object.fromEntries(entries.slice(0, 8).map(([key, value]) => [key.slice(0, 80), typeof value === 'string' ? value.slice(0, 1000) : String(JSON.stringify(value) ?? '').slice(0, 300)]));
}
export function imageSummaries(blocks) {
 const images = blocks.filter(block => block.type === 'image');
 return images.length ? images.slice(0, 4).map(block => ({ mimeType: String(block.mimeType ?? '').slice(0, 40), bytes: Math.max(0, Math.floor((block.data?.length ?? 0) * 3 / 4) - (/=*$/.exec(block.data ?? '')[0].length)) })) : undefined;
}
export const validToolCallId = id => typeof id === 'string' && id.length > 0 && id.length <= 200;

function documentsFor(entry, byId, text) {
 // Later replies may cite an earlier write. Only carry explicit inline references
 // across answer boundaries, never infer permission to open a filesystem path.
 const references = new Set();
 for (const match of text.matchAll(/`([^`\r\n]+\.md)`|\]\(([^\s()]{1,512}\.md)\)/gi)) {
  references.add(match[1] ?? match[2]);
  if (references.size === 32) break;
 }
 let immediate = true;
 const results = new Set(), paths = new Set(), documents = [], seen = new Set();
 for (let item = byId.get(entry.parentId); item && !seen.has(item.id); item = byId.get(item.parentId)) {
  seen.add(item.id);
  const m = item.message;
  if (m?.role === 'user') immediate = false;
  if (!immediate && (!references.size || seen.size > 512)) break;
  if (m?.role === 'toolResult' && !m.isError) results.add(m.toolCallId);
  if (m?.role !== 'assistant') continue;
  if (!Array.isArray(m.content)) { immediate = false; continue; }
  for (const block of m.content) {
   const path = block.arguments?.path;
   if (block.type !== 'toolCall' || !['write_plan_doc', 'write'].includes(block.name) || !results.has(block.id) || !validToolCallId(block.id) || typeof path !== 'string' || path.length > 512 || !/\.md$/i.test(path) || paths.has(path)) continue;
   if (!immediate && ![...references].some(ref => ref === path || ref.endsWith('/' + path))) continue;
   paths.add(path); documents.push({ path, callId: block.id });
   if (documents.length === 8) return documents;
  }
  if (messageText(m).trim()) immediate = false;
 }
 return documents;
}

const messageText = source => typeof source.content === 'string' ? source.content : (Array.isArray(source.content) ? source.content : []).filter(block => block.type === 'text').map(block => block.text).join('\n');

export function textChunk(entries, id, offset) {
 const entry = entries.find(item => item.id === id && item.type === 'message');
 if (!['user', 'assistant'].includes(entry?.message?.role)) throw Object.assign(Error('Message not found'), { status: 404 });
 const text = messageText(entry.message);
 if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) throw Object.assign(Error('Invalid offset'), { status: 400 });
 const chunk = jsonPrefix(text.slice(offset), 100000);
 return { messageId: id, offset, chunk, done: offset + chunk.length === text.length };
}

// Only explicit delivery receipts. Reviewer transcripts, handoffs and raw errors
// may contain secrets or active markup. Never pass them through to the renderer.
export function commandReceipt(entry) {
 if (entry?.type !== 'custom_message' || entry.display !== true ||
     !['commit-and-push-result','pr-and-merge-result','pr-and-review-result'].includes(entry.customType)) return;
 const command = entry.customType.slice(0,-7);
 const body = messageText(entry);
 const final = body.match(/^Final state: (PASS|BLOCKED|FAIL)[ \t]*$/gm)?.at(-1)?.trim();
 return { id:entry.id, role:'assistant', notice:true, commandReceipt:true, timestamp:entry.timestamp,
  text:'/' + command + ' · ' + (final ?? (body.startsWith('/' + command + ' — Fehler') ? 'Error' : 'Result received · verify outcome')) };
}

export function projectMessage(entry, budget = 100000, byId) {
 const receipt = commandReceipt(entry);
 if (receipt) return receipt;
 const source = voiceInput(entry) ? { ...entry, role: 'user' } : entry.message, blocks = Array.isArray(source.content) ? source.content : [];
 // `timestamp` is when the entry was appended; `order` is when the message was created (a message typed while
 // the agent works is appended AFTER the running step, but belongs where it was typed).
 const message = { id: entry.id, role: source.role, timestamp: entry.timestamp ?? source.timestamp, ...(Number.isFinite(source.timestamp) ? { order: source.timestamp } : {}),
  text: messageText(source),
  ...(source.role === 'assistant' ? { thinking: blocks.filter(block => block.type === 'thinking').map(block => block.thinking ?? '').join('\n').slice(-12000) } : {}),
  ...(source.role === 'toolResult' ? { toolCallId: source.toolCallId, toolName: source.toolName, isError: source.isError === true, ...(Number.isFinite(source.durationMs) ? { durationMs: source.durationMs } : {}) } : {}),
  // A turn that ended in an error has no content: its error text is the message (PI's TUI shows it the same way).
  ...(source.role === 'assistant' && (source.stopReason === 'error' || source.stopReason === 'aborted') ? { error: String(source.errorMessage || (source.stopReason === 'aborted' ? 'Aborted' : 'Error')).slice(0, 2000), stopReason: source.stopReason } : {}),
  // Image bytes never travel in a page (bounded frames); the client shows what exists.
  ...(imageSummaries(blocks) ? { images: imageSummaries(blocks) } : {}) };
 if (byId && source.role === 'assistant' && message.text.trim()) {
  const documents = documentsFor(entry, byId, message.text);
  if (documents.length) message.documents = documents;
 }
 if (Buffer.byteLength(JSON.stringify(message)) > budget) {
  // Reasoning is a preview; never trade away answer text to keep it.
  delete message.thinking;
  if (Buffer.byteLength(JSON.stringify(message)) > budget) {
   message.truncated = true;
   message.textLength = message.text.length;
   message.text = jsonPrefix(message.text, budget - Buffer.byteLength(JSON.stringify({ ...message, text: '' })));
  }
 }
 return message;
}
/** The main chat holds what a person reads: what the operator wrote and what the agent answered (text, reasoning, an error, images).
 * Tool calls and their outputs are NOT messages of the chat - they live in the Agents panel, like the Hayate agents. An answer that
 * only called tools (no text, no reasoning, no error) is not shown at all. */
const voiceInput = entry => entry?.type === 'custom_message' && entry.customType === VOICE_INPUT && entry.display === true;
export function meaningful(entry) {
 if (voiceInput(entry) || commandReceipt(entry)) return true;
 if (entry?.type !== 'message') return false;
 const source = entry.message, role = source?.role;
 if (role === 'user') return true;
 if (role !== 'assistant') return false;
 if (source.stopReason === 'error' || source.stopReason === 'aborted') return true;
 if (typeof source.content === 'string') return source.content.trim() !== '';
 return (Array.isArray(source.content) ? source.content : []).some(block => block?.type === 'image' || block?.type === 'text' && String(block.text ?? '').trim() !== '' || block?.type === 'thinking' && String(block.thinking ?? '').trim() !== '');
}
const visible = meaningful;
/** The same rule for already projected messages (a page from a connector started before this rule): tool results and answers that only
 * called tools are dropped, the tool calls of the others are removed. Nothing else changes. */
export function quiet(messages) {
 return (Array.isArray(messages) ? messages : []).filter(message => message?.role === 'user' || message?.role === 'assistant' && (message.error || message.stopReason === 'error' || message.stopReason === 'aborted' || String(message.text ?? '').trim() || String(message.thinking ?? '').trim() || message.images?.length))
  .map(message => message.toolCalls ? (({ toolCalls, ...rest }) => rest)(message) : message);
}

// Keep the longest complete Unicode prefix within a JSON wire budget (excluding quotes).
export function jsonPrefix(text, bytes) {
 let lo = 0, hi = Math.min(text.length, Math.max(0, bytes));
 while (lo < hi) {
  const mid = Math.ceil((lo + hi) / 2);
  if (Buffer.byteLength(JSON.stringify(text.slice(0, mid))) - 2 <= bytes) lo = mid;
  else hi = mid - 1;
 }
 if (lo < text.length && /[\uD800-\uDBFF]/.test(text[lo - 1])) lo--;
 return text.slice(0, lo);
}

/** Token and context figures like PI's TUI footer, derived only from the branch itself.
 * `tokens` is the last successful assistant turn's context size (what the next prompt
 * starts from); `totals` are session sums. Pure and bounded: one walk over the branch. */
import { account } from './project-pricing.mjs';
export function sessionUsage(entries, leafId) {
 let ledger;
 const byId = new Map(entries.map(entry => [entry.id, entry]));
 const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
 let entry = byId.get(leafId), tokens, provider, model, thinkingLevel; const seen = new Set();
 const num = value => Number.isFinite(value) && value >= 0 ? value : 0;
 while (entry && !seen.has(entry.id)) {
  seen.add(entry.id);
  const message = entry.type === 'message' ? entry.message : undefined;
  if (message?.role === 'assistant') {
   const usage = message.usage;
   ledger = account({ledger}, {...usage, model:message.model, costUsd:usage?.cost?.total, missingUsage:!usage});
   for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    totals[key] += num(usage?.[key]);
    if (!Number.isSafeInteger(usage?.[key]) || usage[key] < 0) ledger.incompleteCounters = [...new Set([...(ledger.incompleteCounters ?? []), key])];
   }
   if (usage) totals.cost += num(usage.cost?.total);
   if (usage && tokens === undefined && message.stopReason !== 'aborted' && message.stopReason !== 'error') {
    tokens = num(usage.totalTokens) || num(usage.input) + num(usage.output) + num(usage.cacheRead) + num(usage.cacheWrite);
    provider ??= message.provider; model ??= message.model;
   }
  } else if (entry.type === 'model_change') { provider ??= entry.provider; model ??= entry.modelId; }
  else if (entry.type === 'thinking_level_change') thinkingLevel ??= entry.thinkingLevel;
  entry = byId.get(entry.parentId);
 }
 return { tokens: tokens ?? null, provider, model, thinkingLevel, totals, ...(ledger ? {ledger} : {}) };
}

// Use native branch order, not creation timestamps: a steer is inserted only
// after the current step, and an unconsumed queue entry is not in this branch.
// A tool result or a model step with outstanding tool calls is not a final answer.
function assistantStatus(entry) {
 const reason = entry.message?.stopReason;
 if (reason === 'error') return 'failed';
 if (reason === 'aborted') return 'cancelled';
 if (reason === 'length') return 'incomplete';
 if (reason === 'stop' && !(Array.isArray(entry.message.content) && entry.message.content.some(block => block?.type === 'toolCall'))) return 'completed';
 return undefined;
}
function observeStatus(entry, state) {
 if (entry.type !== 'message' || entry.message?.role !== 'assistant') return;
 const terminal = assistantStatus(entry);
 // A user row after a terminal record is a new input, but steering during
 // tool steps still belongs to the same turn. Walking backwards allows the
 // closest earlier terminal record to separate those two groups.
 if (terminal && (state.afterUser || !state.next)) { state.next = terminal; state.afterUser = false; }
 else if (!terminal && !state.next) state.active = true;
}
export function historyPage(entries, leafId, before) {
 const byId = new Map(entries.map(entry => [entry.id, entry]));
 let entry = byId.get(leafId), cursorFound = !before;
 const seen = new Set(), messages = []; let bytes = 0, more = false;
 const status = {};
 while (entry && !seen.has(entry.id)) {
  seen.add(entry.id);
  observeStatus(entry, status);
  if (entry.message?.role === 'user' || voiceInput(entry)) status.afterUser = true;
  if (!cursorFound) { if (entry.id === before) cursorFound = true; entry = byId.get(entry.parentId); continue; }
  if (visible(entry)) {
   const message = projectMessage(entry, 100000, byId);
   if (message.role === 'user') message.deliveryStatus = status.next ?? (status.active ? 'processing' : 'accepted');
   const size = Buffer.byteLength(JSON.stringify(message));
   if (messages.length >= 64 || bytes + size > 120000) { more = true; break; }
   messages.unshift(message); bytes += size;
  }
  entry = byId.get(entry.parentId);
 }
 if (!cursorFound) throw Error('History cursor changed; reload conversation');
 return { messages, before: more && messages.length ? messages[0].id : null, historyTruncated: more, ...(before ? {} : { usage: sessionUsage(entries, leafId) }) };
}

/** Every message the operator sent on the active branch, oldest first: id, creation time, a short preview and the
 * position among ALL visible messages of the chat. Bounded: previews are clipped and at most MAX_OUTLINE marks are
 * returned (the newest ones if a chat has more). One walk over the branch; no message bodies, no tool output. */
export const MAX_OUTLINE = 3000;
/** The relay closes a connection on an answer above 230 000 bytes: an outline stays under OUTLINE_BYTES. First the previews
 * get shorter (every sent message keeps its circle), only then are the oldest marks dropped. */
export const OUTLINE_BYTES = 150000;
export function fitOutline(outline) {
 let marks = outline.marks, truncated = outline.truncated;
 const size = list => Buffer.byteLength(JSON.stringify({ ...outline, marks: list, truncated }));
 for (const length of [120, 60, 30, 0]) {
  marks = outline.marks.map(mark => ({ ...mark, text: mark.text.slice(0, length) }));
  if (size(marks) <= OUTLINE_BYTES) return { ...outline, marks, truncated };
 }
 truncated = true;
 while (marks.length > 1 && size(marks) > OUTLINE_BYTES) marks = marks.slice(Math.ceil(marks.length / 10));
 return { ...outline, marks, truncated };
}
export function historyOutline(entries, leafId) {
 const byId = new Map(entries.map(entry => [entry.id, entry]));
 const branch = []; const seen = new Set();
 for (let entry = byId.get(leafId); entry && !seen.has(entry.id); entry = byId.get(entry.parentId)) { seen.add(entry.id); if (visible(entry)) branch.push(entry); }
 branch.reverse();
 const marks = [];
 branch.forEach((entry, index) => {
  if (entry.message?.role !== 'user') return;
  const source = entry.message, blocks = Array.isArray(source.content) ? source.content : [];
  const text = typeof source.content === 'string' ? source.content : blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const when = Number.isFinite(source.timestamp) ? source.timestamp : entry.timestamp;
  marks.push({ id: entry.id, at: when, index, text: text.replace(/\s+/g, ' ').trim().slice(0, 120) });
 });
 return fitOutline({ marks: marks.slice(-MAX_OUTLINE), total: branch.length, truncated: marks.length > MAX_OUTLINE });
}

/** A window of the branch around one message (before and after it), for jumping to a message that is not loaded.
 * `before` is the usual cursor for older pages; `newer` says whether messages after the window exist. */
export function historyAround(entries, leafId, id, { before = 32, after = 31 } = {}) {
 const byId = new Map(entries.map(entry => [entry.id, entry]));
 const branch = []; const seen = new Set(); const status = { users: new Map() };
 for (let entry = byId.get(leafId); entry && !seen.has(entry.id); entry = byId.get(entry.parentId)) {
  seen.add(entry.id); observeStatus(entry, status);
  if (entry.message?.role === 'user' || voiceInput(entry)) { status.afterUser = true; status.users.set(entry.id, status.next ?? (status.active ? 'processing' : 'accepted')); }
  if (visible(entry)) branch.push(entry);
 }
 branch.reverse();
 const at = branch.findIndex(entry => entry.id === id);
 if (at < 0) throw Object.assign(Error('Message not found'), { status: 404 });
 const picked = []; let bytes = 0;
 // The target first, then alternately older and newer neighbours until the count or the byte budget is used.
 const take = index => { const message = projectMessage(branch[index], 100000, byId); if (message.role === 'user') message.deliveryStatus = status.users.get(message.id); const size = Buffer.byteLength(JSON.stringify(message)); if (picked.length && (bytes + size > 120000 || picked.length >= before + after + 1)) return false; bytes += size; picked.push({ index, message }); return true; };
 take(at);
 let lo = at - 1, hi = at + 1, okLo = true, okHi = true;
 while ((okLo && lo >= 0 && lo >= at - before) || (okHi && hi < branch.length && hi <= at + after)) {
  if (okHi && hi < branch.length && hi <= at + after) { okHi = take(hi); hi++; }
  if (okLo && lo >= 0 && lo >= at - before) { okLo = take(lo); lo--; }
 }
 picked.sort((a, b) => a.index - b.index);
 const first = picked[0].index, last = picked.at(-1).index;
 return { messages: picked.map(item => item.message), before: first > 0 ? picked[0].message.id : null, historyTruncated: first > 0, newer: last < branch.length - 1, around: id };
}

/** Image bytes never travel in a page. A client asks for one block of one visible
 * message and receives bounded base64 chunks it assembles into a blob URL. */
export const IMAGE_CHUNK_BYTES = 60000;
export function imageChunk(entries, messageId, index, offset = 0) {
 if (!Array.isArray(entries) || typeof messageId !== 'string' || !Number.isSafeInteger(index) || index < 0 || index > 3 || !Number.isSafeInteger(offset) || offset < 0) throw Object.assign(Error('Invalid image request'), { status: 400 });
 const entry = entries.find(item => item?.id === messageId && item.type === 'message');
 const blocks = Array.isArray(entry?.message?.content) ? entry.message.content.filter(block => block.type === 'image') : [];
 const block = blocks[index];
 if (!block || typeof block.data !== 'string' || !/^image\/(png|jpeg|webp)$/.test(block.mimeType)) throw Object.assign(Error('Image not found'), { status: 404 });
 if (block.data.length > Math.ceil(5 * 1024 * 1024 / 3) * 4) throw Object.assign(Error('Image exceeds 5 MiB'), { status: 413 });
 const bytes = Buffer.from(block.data, 'base64');
 if (bytes.length > 5 * 1024 * 1024) throw Object.assign(Error('Image exceeds 5 MiB'), { status: 413 });
 if (offset > bytes.length) throw Object.assign(Error('Invalid image offset'), { status: 400 });
 const end = Math.min(bytes.length, offset + IMAGE_CHUNK_BYTES);
 return { mimeType: block.mimeType, size: bytes.length, offset, data: bytes.subarray(offset, end).toString('base64'), done: end >= bytes.length, next: end };
}
