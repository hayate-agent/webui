// A view of ALL open orders of one agent (neutral feature `orders-list-v1`), not tied to the chat that happens to be open.
// Per order: what it is, which chat it belongs to, what the agent does with it now, and Start / Stop / Finish for exactly the
// actions the agent offers (as icons, the same ones as on the Agents cards). Finishing asks first. Plain DOM so it can be tested without a browser framework.
import { iconAction } from './icon-action.js';
export const ORDERS_FEATURE = 'orders-list-v1';
const LABEL = { start: 'Start', stop: 'Stop work', done: 'Close order' };
const NOTE = { start: 'Starting…', stop: 'Stopping…', done: 'Finishing…' };
const ASK = new Set(['done']);
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const notes = new Map();   // `${streamId}\u0000${orderId}` -> { pending, note, until }

export function renderOrders(root, data, { control, confirm, openChat, refresh }) {
  root.replaceChildren();
  const list = Array.isArray(data?.orders) ? data.orders : undefined;
  if (!list) { root.append(el('p', 'orders-empty', 'No answer from the agent. The list may be out of date; it is tried again in a few seconds.')); return; }
  if (!list.length) { root.append(el('p', 'orders-empty', 'No open orders.')); return; }
  const head = el('p', 'orders-count', data.total > list.length ? `${list.length} of ${data.total} open orders (newest first)` : `${list.length} open order${list.length === 1 ? '' : 's'}`);
  const ul = el('ul', 'orders-list');
  for (const order of list) {
    const key = `${order.streamId}\u0000${order.orderId}`, item = el('li', 'orders-item'); item.dataset.orderId = order.orderId;
    const goal = el('div', 'orders-goal', order.goal || 'No description'); if (order.goal) goal.title = order.goal;
    const meta = el('div', 'orders-meta');
    const chat = el('button', 'orders-chat', order.streamTitle || 'Chat'); chat.type = 'button'; chat.title = 'Open this chat'; chat.onclick = () => openChat(order);
    meta.append(chat); if (order.runtime) meta.append(el('span', 'orders-runtime', order.runtime));
    const ask = typeof order.question === 'string' && order.question ? el('div', 'orders-question', order.question) : null;
    const row = el('div', 'orders-actions');
    const state = notes.get(key); if (state && !state.pending && state.until < Date.now()) notes.delete(key);
    for (const action of (Array.isArray(order.actions) ? order.actions : []).filter(name => LABEL[name])) {
      const button = iconAction(action, LABEL[action]); button.classList.add('orders-action'); button.dataset.orderAction = action; button.disabled = notes.get(key)?.pending === true;
      button.onclick = async () => {
        if (button.disabled || notes.get(key)?.pending) return;
        if (ASK.has(action) && !await confirm(order, action)) return;
        if (notes.get(key)?.pending) return;
        notes.set(key, { pending: true, note: '', until: 0 }); for (const other of row.querySelectorAll('button')) other.disabled = true;
        let note; try { const answer = await control(order, action); note = answer?.refused ? 'Not possible right now' : NOTE[action]; } catch { note = 'Failed - try again'; }
        notes.set(key, { pending: false, note, until: Date.now() + 8000 }); refresh();
      };
      row.append(button);
    }
    const shown = notes.get(key); if (shown?.note) row.append(el('span', 'orders-note', shown.note));
    item.append(goal, meta, ...(ask ? [ask] : []), row); ul.append(item);
  }
  root.append(head, ul);
}
