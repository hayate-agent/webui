import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateRead, atomicWrite, ID, UUID } from './state.mjs';

// Same operator-facing rules as Hayate. Stored ONLY in the connector, never in Hermes' DB.
const ACK = new Set(['👍', '👍🏻', '👍🏼', '👍🏽', '👍🏾', '👍🏿', '✅', '✔️', '🙏', '👌', '❤️', '🎉', '💯', '👏', '🆗']);
const fail = () => { throw Error('Hermes reaction unavailable; no work replayed'); };
export async function createReactions({ directory, writable, page, ready, wake, log, journal }) {
 const file = path.join(directory, 'reactions.json'); let data;
 try { data = await privateRead(file); } catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, sessions: {} }; }
 if (data.version !== 1 || !data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) fail();
 let queue = Promise.resolve();
 const serialize = fn => { const task = queue.then(fn); queue = task.catch(() => {}); return task; };
 const save = async next => {
  // Fail closed rather than silently pruning receipts or unboundedly growing state.
  if (Buffer.byteLength(JSON.stringify(next)) > 1500000) fail();
  await atomicWrite(file, next); data = next;
 };
 const rows = (id, messageId) => data.sessions[id]?.messages?.[messageId] ?? [];
 const overlay = (id, message) => ({ ...message, reactions: [...(message.reactions ?? []), ...structuredClone(rows(id, message.id))] });
 return {
  overlay,
  async react(id, input, operationId) {
   if (!ID.test(id ?? '') || !writable(id) || !UUID.test(operationId ?? '') || typeof input.messageId !== 'string' || !/^\d{1,16}$/.test(input.messageId) || !Number.isSafeInteger(Number(input.messageId)) || Number(input.messageId) < 1
    || typeof input.emoji !== 'string' || input.emoji !== input.emoji.trim() || input.emoji.length > 16 || /[\p{L}\p{N}\s<>&"']/u.test(input.emoji) || !/\p{Extended_Pictographic}/u.test(input.emoji)
    || input.remove !== undefined && typeof input.remove !== 'boolean') fail();
   const { messageId, emoji } = input, remove = input.remove === true;
   return serialize(() => journal.run(operationId, { action: 'react', id, messageId, emoji, remove }, async () => {
    // Resolve the stable native row inside THIS session, including bounded older pages.
    let target, cursor;
    for (let count = 0; count < 50; count++) {
     const result = await page(id, cursor);
     target = result.messages.find(message => message.id === messageId);
     if (target || !result.before || result.before === cursor) break;
     cursor = result.before;
    }
    if (!target || !['user', 'assistant'].includes(target.role)) fail();
    const had = rows(id, messageId), present = had.some(row => row.emoji === emoji);
    if (remove ? !present : present) return { reacted: true, changed: false, reactions: overlay(id, target).reactions, woke: false, ...(data.sessions[id]?.pendingWake ? { deliveryUnknown: true } : {}) };
    const shouldWake = !remove && !ACK.has(emoji);
    if (shouldWake) {
     if (data.sessions[id]?.pendingWake) fail();
     await ready(id); // Refuse busy/uncertain BEFORE changing the annotation.
    }
    if (!remove && had.length >= 16) fail();
    const next = structuredClone(data);
    next.sessions[id] ??= { messages: {} };
    const reactions = remove ? had.filter(row => row.emoji !== emoji) : [...had, { emoji, by: 'operator', at: Date.now() }];
    if (reactions.length) next.sessions[id].messages[messageId] = reactions;
    else delete next.sessions[id].messages[messageId];
    // A durable before-send fence prevents retries/new request IDs from waking twice.
    // Uncertain delivery stays fenced across removal, re-add and connector restarts.
    const wakeId = shouldWake ? randomUUID() : undefined;
    if (shouldWake) next.sessions[id].pendingWake = { id: wakeId, messageId, emoji };
    await save(next);
    log.append(id, 'history.reset', {});
    if (shouldWake) {
     const quote = target.text.replace(/\s+/g, ' ').trim().slice(0, 400);
     const text = `[Reaction ${emoji} ${target.role === 'assistant' ? 'on your message' : 'on my message'}${quote ? `: "${quote}"` : ''}] Treat this as my reply to that message. Work out from the context what the emoji means. Answer or act only if that calls for it; if there is nothing to add, reply exactly NO_REPLY.`;
     try {
      const receipt = await wake(id, text, wakeId);
      if (receipt?.accepted !== true) fail();
      const confirmed = structuredClone(data); delete confirmed.sessions[id].pendingWake; await save(confirmed);
     } catch {
      // Annotation succeeded, delivery did not confirm. Do not lie that nothing changed,
      // and never resubmit. Existing send journal/native uncertainty remain authoritative.
      return { reacted: true, changed: true, reactions: overlay(id, target).reactions, woke: false, deliveryUnknown: true };
     }
    }
    return { reacted: true, changed: true, reactions: overlay(id, target).reactions, woke: shouldWake };
   }));
  },
  async stop() { await queue; },
 };
}
