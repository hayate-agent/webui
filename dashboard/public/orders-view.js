// One order list for an agent, with an origin marker when an order came from MCP.
import { iconAction } from './icon-action.js';
export const ORDERS_FEATURE = 'orders-list-v1';
const LABEL = { start: 'Start', stop: 'Stop work', done: 'Close order' };
const NOTE = { start: 'Starting…', stop: 'Stopping…', done: 'Finishing…' };
const MCP_STATUS = new Map([['queued', 'Queued'], ['running', 'Running'], ['done', 'Done'], ['failed', 'Failed'], ['cancelled', 'Cancelled']]);
const mcpStatus = order => order.stopping ? 'Stop requested' : MCP_STATUS.get(order.status) ?? 'Unknown';
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };

export function mergeOrderSources(normal, mcp) {
  const local = normal.value, external = mcp.value;
  if (!Array.isArray(local?.orders) && !Array.isArray(external?.orders)) return undefined;
  const fromMcp = (external?.orders ?? []).map(order => ({ origin: 'mcp', orderId: order.id, goal: order.title, client: order.client,
    runtime: mcpStatus(order), updatedAt: Date.parse(order.updatedAt) || 0,
    actions: !order.stopping && ['queued', 'running'].includes(order.status) ? ['stop'] : [] }));
  const orders = [...(local?.orders ?? []), ...fromMcp].sort((a, b) => b.updatedAt - a.updatedAt);
  return { orders, total: (local?.total ?? local?.orders?.length ?? 0) + fromMcp.length, includesMcp: Array.isArray(external?.orders), partial: normal.status === 'rejected' || mcp.status === 'rejected' };
}

export function renderOrders(root, data, { control, confirm, openChat, refresh, detail, release, notes = new Map(), expanded = new Map() }) {
  root.replaceChildren();
  const list = Array.isArray(data?.orders) ? data.orders : undefined;
  if (!list) { root.append(el('p', 'orders-empty', 'No answer from the agent. The list may be out of date; it is tried again in a few seconds.')); return; }
  if (data.partial) root.append(el('p', 'orders-empty', 'Some orders could not be loaded.'));
  if (!list.length) { root.append(el('p', 'orders-empty', data.includesMcp || data.partial ? 'No orders to show.' : 'No open orders.')); return; }
  const kind = data.includesMcp ? 'order' : 'open order';
  const head = el('p', 'orders-count', data.total > list.length ? `${list.length} of ${data.total} ${kind}s (newest first)` : `${list.length} ${kind}${list.length === 1 ? '' : 's'}`);
  const ul = el('ul', 'orders-list');
  const keep = new Set();
  for (const order of list) {
    const isMcp = order.origin === 'mcp', key = `${isMcp ? 'mcp' : order.streamId}\u0000${order.orderId}`;
    const item = el('li', 'orders-item'); item.dataset.orderId = order.orderId;
    if (isMcp) keep.add(key);
    const goal = el('div', 'orders-goal', order.goal || 'No description'); if (order.goal) goal.title = order.goal;
    const meta = el('div', 'orders-meta');
    let details;
    if (isMcp) {
      const marker = el('span', 'orders-origin', 'MCP'); marker.title = 'Submitted over MCP';
      meta.append(marker, el('span', '', order.client));
      details = expanded.get(key);
      if (!details) {
        details = el('details', 'orders-question');
        const summary = el('summary', '', 'Details'), text = el('div', ''); details.append(summary, text);
        let request = 0;
        details.addEventListener('toggle', async () => {
          if (!details.open) return;
          const token = ++request; text.replaceChildren(el('p', '', 'Loading order details…'));
          try {
            const order = await detail(item.dataset.orderId);
            if (request !== token || !details.open) return;
            text.replaceChildren(el('p', '', mcpStatus(order)), ...(order.progress ? [el('p', '', order.progress)] : []),
              ...(order.resultTruncated ? [el('p', '', 'Showing the end of the internal result.')] : []),
              el('p', 'orders-result', order.result ? `Internal result (not shared):\n${order.result}` : 'No internal result text yet.'));
            if (order.releasedResult) text.append(el('p', 'orders-result', `Shared with requester:\n${order.releasedResult}`));
            if (order.canReleaseResult === true && !order.releasedResult && release) {
              const form = el('form', ''), label = el('label', '', 'Summary to share with the requester (no secrets or internal details)');
              const summary = el('textarea', ''); summary.required = true; summary.maxLength = 4000; label.append(summary);
              const send = el('button', '', 'Release summary'); send.type = 'submit';
              const feedback = el('p', ''); feedback.setAttribute('role', 'status');
              form.append(label, send, feedback); text.append(form);
              form.onsubmit = async event => {
                event.preventDefault();
                if (send.disabled || !summary.value.trim()) return;
                send.disabled = true; summary.readOnly = true;
                try {
                  const saved = await release(item.dataset.orderId, summary.value.trim());
                  form.replaceWith(el('p', 'orders-result', `Shared with requester:\n${saved.releasedResult}`));
                } catch { feedback.textContent = 'Could not confirm release. Close and reopen details before retrying.'; }
              };
            }
          } catch { if (request === token) text.replaceChildren(el('p', '', 'Could not load the order details.')); }
        });
        expanded.set(key, details);
      }
    } else {
      const chat = el('button', 'orders-chat', order.streamTitle || 'Chat'); chat.type = 'button'; chat.title = 'Open this chat'; chat.onclick = () => openChat(order); meta.append(chat);
    }
    if (order.runtime) meta.append(el('span', 'orders-runtime', order.runtime));
    const ask = typeof order.question === 'string' && order.question ? el('div', 'orders-question', order.question) : null;
    const row = el('div', 'orders-actions');
    const state = notes.get(key); if (state && !state.pending && state.until < Date.now()) notes.delete(key);
    for (const action of (Array.isArray(order.actions) ? order.actions : []).filter(name => Object.hasOwn(LABEL, name))) {
      const button = iconAction(action, LABEL[action]); button.classList.add('orders-action'); button.dataset.orderAction = action; button.disabled = notes.get(key)?.pending === true;
      button.onclick = async () => {
        if (button.disabled || notes.get(key)?.pending) return;
        notes.set(key, { pending: true, note: '', until: 0 }); for (const other of row.querySelectorAll('button')) other.disabled = true;
        let note = '';
        try {
          if (action !== 'done' && !isMcp || await confirm(order, action)) {
            const answer = await control(order, action);
            note = answer?.refused ? 'Not possible right now' : NOTE[action];
          }
        } catch { note = 'Could not confirm the action. Refresh before trying again.'; }
        notes.set(key, { pending: false, note, until: Date.now() + 8000 });
        if (note) refresh(); else for (const other of row.querySelectorAll('button')) other.disabled = false;
      };
      row.append(button);
    }
    const shown = notes.get(key); if (shown?.note) row.append(el('span', 'orders-note', shown.note));
    item.append(goal, meta, ...(ask ? [ask] : []), ...(details ? [details] : []), row); ul.append(item);
  }
  for (const key of expanded.keys()) if (!keep.has(key)) expanded.delete(key);
  root.append(head, ul);
}
