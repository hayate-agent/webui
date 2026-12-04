import path from 'node:path';
import { readFile, writeFile, rename } from 'node:fs/promises';

// Emoji reactions on PI messages (`reactions-v1`), same operator-facing rules as the Hayate and Hermes agents. They are stored ONLY
// here in the gateway (PI's session file is never touched) and shown on the message when a page is read.
// An acknowledging emoji only annotates. Any other new emoji is delivered to the session as the operator's reply naming the message.
const ACK = new Set(['👍', '👍🏻', '👍🏼', '👍🏽', '👍🏾', '👍🏿', '✅', '✔️', '🙏', '👌', '❤️', '🎉', '💯', '👏', '🆗']);
const fail = reason => { throw Error('PI reaction unavailable: ' + reason); };
const MAX_BYTES = 1_500_000;
export async function createPiReactions({ directory, page, wake, log }) {
 const file = path.join(directory, 'pi-reactions.json'); let data;
 try { data = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, sessions: {} }; }
 if (data.version !== 1 || !data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) fail('state file unreadable');
 let queue = Promise.resolve();
 const serialize = fn => { const task = queue.then(fn); queue = task.catch(() => {}); return task; };
 const save = async next => {
  if (Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES) fail('state full');
  await writeFile(file + '.tmp', JSON.stringify(next), { mode: 0o600 }); await rename(file + '.tmp', file); data = next;
 };
 const rows = (id, messageId) => data.sessions[id]?.messages?.[messageId] ?? [];
 const overlay = (id, message) => rows(id, message.id).length ? { ...message, reactions: [...(message.reactions ?? []), ...structuredClone(rows(id, message.id))] } : message;
 return {
  overlay,
  overlayPage(id, result) { return Array.isArray(result?.messages) && data.sessions[id] ? { ...result, messages: result.messages.map(message => overlay(id, message)) } : result; },
  async react(id, input) {
   if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || typeof input?.messageId !== 'string' || !input.messageId || input.messageId.length > 128
    || typeof input.emoji !== 'string' || input.emoji !== input.emoji.trim() || input.emoji.length > 16 || /[\p{L}\p{N}\s<>&"']/u.test(input.emoji) || !/\p{Extended_Pictographic}/u.test(input.emoji)
    || input.remove !== undefined && typeof input.remove !== 'boolean') fail('invalid request');
   const { messageId, emoji } = input, remove = input.remove === true;
   return serialize(async () => {
    // Resolve the message inside THIS session, including bounded older pages.
    let target, cursor;
    for (let count = 0; count < 50; count++) {
     const result = await page(id, cursor);
     target = result.messages.find(message => message.id === messageId);
     if (target || !result.before || result.before === cursor) break;
     cursor = result.before;
    }
    if (!target || !['user', 'assistant'].includes(target.role)) fail('message not found');
    const had = rows(id, messageId), present = had.some(row => row.emoji === emoji);
    if (remove ? !present : present) return { reacted: true, changed: false, reactions: overlay(id, target).reactions ?? [], woke: false };
    if (!remove && had.length >= 16) fail('too many reactions');
    const next = structuredClone(data); next.sessions[id] ??= { messages: {} };
    const reactions = remove ? had.filter(row => row.emoji !== emoji) : [...had, { emoji, by: 'operator', at: Date.now() }];
    if (reactions.length) next.sessions[id].messages[messageId] = reactions; else delete next.sessions[id].messages[messageId];
    await save(next);
    log.append(id, 'history.reset', { reason: 'reaction' });
    const shouldWake = !remove && !ACK.has(emoji);
    if (!shouldWake) return { reacted: true, changed: true, reactions: overlay(id, target).reactions ?? [], woke: false };
    const quote = String(target.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const text = `[Reaction ${emoji} ${target.role === 'assistant' ? 'on your message' : 'on my message'}${quote ? `: "${quote}"` : ''}] Treat this as my reply to that message. Work out from the context what the emoji means. Answer or act only if that calls for it; if nothing is needed, answer exactly NO_REPLY.`;
    try { await wake(id, text); }
    // The annotation is saved; the delivery did not confirm. Never resubmit on our own.
    catch { return { reacted: true, changed: true, reactions: overlay(id, target).reactions ?? [], woke: false, deliveryUnknown: true }; }
    return { reacted: true, changed: true, reactions: overlay(id, target).reactions ?? [], woke: true };
   });
  },
 };
}
