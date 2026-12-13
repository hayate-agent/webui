/** REST submits chat to the backend outbox; WSS carries status only. A lost
 * HTTP reply is uncertain, so an unchanged draft must keep its message ID.
 * Nothing in this client retries mutations automatically. */
export const CHAT_OUTBOX = '/api/workspace/chat-outbox';
// Only the backend's explicit pre-enqueue refusal permits the live REST path.
// A generic 409, timeout, malformed response or missing capability is uncertain.
export const isExplicitUnsupported = error => error?.status === 409 &&
  error.code === 'DURABLE_CHAT_UNSUPPORTED' && error.queued === false;
const states = new Set(['queued', 'sending', 'delivered', 'failed']);
const valid = row => row && typeof row.id === 'string' && typeof row.agentId === 'string' && typeof row.streamId === 'string' && states.has(row.state) && Number.isSafeInteger(row.updatedAt);

export function createChatOutboxClient({ request, onChange = () => {} }) {
 const chats = new Map();
 const key = (agentId, streamId) => JSON.stringify([agentId, streamId]);
 const needsUpdate = (before, after) => {
  if (!before) return true;
  if (before.updatedAt !== after.updatedAt) return before.updatedAt < after.updatedAt;
  // Network replies and WebSocket frames can overtake each other. When two
  // updates share a timestamp, do not let an older queued response regress a
  // confirmed terminal result (or a send already in progress).
  const rank = { queued: 0, sending: 1, failed: 2, delivered: 3 };
  return rank[before.state] <= rank[after.state];
 };
 function receive(message, notify = true) {
  if (!valid(message)) return false;
  const chat = key(message.agentId, message.streamId);
  const rows = chats.get(chat) ?? new Map();
  if (!needsUpdate(rows.get(message.id), message)) return false;
  rows.set(message.id, message);
  if (rows.size > 100) rows.delete(rows.keys().next().value);
  chats.delete(chat); chats.set(chat, rows);
  if (chats.size > 32) chats.delete(chats.keys().next().value);
  if (notify) onChange(message.agentId, message.streamId);
  return true;
 }
 return {
  receive,
  list(agentId, streamId) { return [...(chats.get(key(agentId, streamId))?.values() ?? [])]; },
  async refresh(agentId, streamId) {
   const query = new URLSearchParams({ agentId, streamId });
   const result = await request(`${CHAT_OUTBOX}?${query}`);
   if (!Array.isArray(result?.messages)) throw Error('Invalid chat outbox status response');
   let changed = false;
   for (const row of result.messages) if (row?.agentId === agentId && row?.streamId === streamId) changed = receive(row, false) || changed;
   if (changed) onChange(agentId, streamId);
  },
  async submit(message) {
   const result = await request(CHAT_OUTBOX, message);
   const row = result?.message;
   if (!valid(row) || row.id !== message.id || row.agentId !== message.agentId || row.streamId !== message.streamId) throw Error('Chat acceptance unconfirmed; retry the same draft');
   receive(row);
   return chats.get(key(row.agentId, row.streamId))?.get(row.id) ?? row;
  },
 };
}
