// One order list for an agent, with an origin marker when an order came from MCP.
import { iconAction } from './icon-action.js';
export const ORDERS_FEATURE = 'orders-list-v1';
const LABEL = { start: 'Start', stop: 'Stop work', done: 'Close order' };
const NOTE = { start: 'Starting…', stop: 'Stopping…', done: 'Finishing…' };
const MCP_STATUS = new Map([['queued', 'Queued'], ['running', 'Running'], ['done', 'Done'], ['failed', 'Failed'], ['cancelled', 'Cancelled']]);
const mcpStatus = order => order.stopping ? 'Stop requested' : MCP_STATUS.get(order.status) ?? 'Unknown';
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };

const AGENTOS_STATUS = new Map([['open', 'Open'], ['ready', 'Ready'], ['queued', 'Queued'], ['running', 'Running'], ['awaiting_acceptance', 'Awaiting acceptance'], ['done', 'Completed'], ['failed', 'Failed'], ['blocked', 'Blocked'], ['cancelled', 'Cancelled']]);

export function mergeOrderSources(normal, mcp, agentos = {}) {
  const local = normal.value, external = mcp.value, tasks = agentos.value;
  if (!Array.isArray(local?.orders) && !Array.isArray(external?.orders) && !Array.isArray(tasks?.orders)) return undefined;
  const fromMcp = (external?.orders ?? []).map(order => ({ origin: 'mcp', orderId: order.id, goal: order.title, client: order.client,
    runtime: mcpStatus(order), updatedAt: Date.parse(order.updatedAt) || 0,
    actions: !order.stopping && ['queued', 'running'].includes(order.status) ? ['stop'] : [] }));
  const fromAgentOs = (tasks?.orders ?? []).map(task => ({ origin: 'agentos', orderId: task.id, goal: task.title, assignee: task.assignee,
    result: task.result, runtime: AGENTOS_STATUS.get(task.status) ?? task.status, updatedAt: Date.parse(task.createdAt) || 0 }));
  const orders = [...(local?.orders ?? []), ...fromMcp, ...fromAgentOs].sort((a, b) => b.updatedAt - a.updatedAt);
  return { orders, total: (local?.total ?? local?.orders?.length ?? 0) + fromMcp.length + fromAgentOs.length, includesExternal: Array.isArray(external?.orders) || Array.isArray(tasks?.orders),
    agentOsHasMore: tasks?.hasMore, partial: [normal, mcp, agentos].some(source => source.status === 'rejected') };
}

export function renderOrders(root, data, { control, confirm, openChat, refresh, detail, releaseLegacy, jobCommand, jobStreams = [], notes = new Map(), expanded = new Map() }) {
  root.replaceChildren();
  if (jobCommand) {
    const form = el('form', 'orders-question'), label = el('label', '', 'Chat for background job'), select = el('select', '');
    for (const stream of jobStreams) { const option = el('option', '', stream.title || stream.id); option.value = stream.id; select.append(option); }
    label.append(select); const taskLabel = el('label', '', 'Task'), task = el('textarea', ''); task.required = true; taskLabel.append(task);
    const button = el('button', '', 'Start background job'); button.type = 'submit'; button.disabled = !jobStreams.length;
    const status = el('p', 'orders-note'); status.setAttribute('role', 'status');
    if (!jobStreams.length) status.textContent = 'Create a chat before starting a background job.';
    form.append(label, taskLabel, button, status); root.append(form);
    form.onsubmit = async event => {
      event.preventDefault(); if (button.disabled || !task.value.trim()) return;
      button.disabled = true;
      try { await jobCommand({ streamId: select.value }, 'run', task.value); status.textContent = 'Command sent. Check the chat for the result.'; }
      catch { status.textContent = 'Could not confirm the command. Check the chat before retrying.'; }
      finally { button.disabled = false; }
    };
  }
  const list = Array.isArray(data?.orders) ? data.orders : undefined;
  if (!list) { root.append(el('p', 'orders-empty', 'No answer from the agent. The list may be out of date; it is tried again in a few seconds.')); return; }
  if (data.partial) { const note = el('p', 'orders-empty', 'Some orders could not be loaded.'); note.setAttribute('role', 'status'); root.append(note); }
  if (!list.length) { root.append(el('p', 'orders-empty', jobCommand ? 'No jobs to show.' : data.includesExternal || data.partial ? 'No orders to show.' : 'No open orders.')); return; }
  const kind = jobCommand && !data.includesExternal ? 'job' : data.includesExternal ? 'order' : 'open order';
  if (data.agentOsHasMore) root.append(el('p', 'orders-empty', 'Showing only the most recent AgentOS tasks.'));
  const head = el('p', 'orders-count', data.total > list.length ? `${list.length} of ${data.total} ${kind}s (newest first)` : `${list.length} ${kind}${list.length === 1 ? '' : 's'}`);
  const ul = el('ul', 'orders-list');
  const keep = new Set();
  for (const order of list) {
    const isMcp = order.origin === 'mcp', isAgentOs = order.origin === 'agentos';
    const key = `${isMcp || isAgentOs ? order.origin : order.streamId}\u0000${order.orderId}`;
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
              el('p', 'orders-result', order.result ? `Internal result (unredacted):\n${order.result}` : 'No internal result text yet.'));
            if (order.releasedResult) text.append(el('p', 'orders-result', `Returned to requester:\n${order.releasedResult}`));
            // Old agents still explicitly advertise the manual release workflow
            // on a terminal order. New agents never send this flag.
            if (order.canReleaseResult === true && !order.releasedResult && releaseLegacy) {
              const form = el('form', ''), label = el('label', '', 'Summary to share (old agent; omit secrets and internal details)');
              const input = el('textarea', ''); input.required = true; input.maxLength = 4000; label.append(input);
              const send = el('button', '', 'Release summary'); send.type = 'submit';
              const feedback = el('p', ''); feedback.setAttribute('role', 'status');
              form.append(label, send, feedback); text.append(form);
              form.onsubmit = async event => {
                event.preventDefault();
                if (send.disabled || !input.value.trim()) return;
                send.disabled = true; input.readOnly = true;
                try {
                  const saved = await releaseLegacy(item.dataset.orderId, input.value.trim());
                  form.replaceWith(el('p', 'orders-result', `Returned to requester:\n${saved.releasedResult}`));
                } catch { feedback.textContent = 'Could not confirm release. Close and reopen details before retrying.'; }
              };
            }
          } catch { if (request === token) text.replaceChildren(el('p', '', 'Could not load the order details.')); }
        });
        expanded.set(key, details);
      }
    } else if (isAgentOs) {
      meta.append(el('span', 'orders-origin', 'AgentOS'), el('span', '', `Assignee: ${order.assignee ?? 'Unassigned'}`));
      if (order.result) details = el('p', 'orders-result', `Result: ${order.result}`);
    } else {
      const chat = el('button', 'orders-chat', order.streamTitle || 'Chat'); chat.type = 'button'; chat.title = 'Open this chat'; chat.onclick = () => openChat(order); meta.append(chat);
    }
    if (order.runtime) meta.append(el('span', 'orders-runtime', order.runtime));
    const ask = typeof order.question === 'string' && order.question ? el('div', 'orders-question', order.question) : null;
    const row = el('div', 'orders-actions');
    const state = notes.get(key); if (state && !state.pending && state.until < Date.now()) notes.delete(key);
    for (const action of (order.backgroundJob === true ? [] : Array.isArray(order.actions) ? order.actions : []).filter(name => Object.hasOwn(LABEL, name))) {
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
    if (!isMcp && jobCommand && order.streamId && order.backgroundJob === true) {
      const panel = el('details', 'orders-question'); panel.append(el('summary', '', 'Background job controls'));
      const status = el('p', 'orders-note'); status.setAttribute('role', 'status');
      const send = async (action, value, questionId, button) => {
        button.disabled = true;
        try { await jobCommand(order, action, value, questionId); status.textContent = 'Command sent. Check the chat for the result.'; }
        catch { status.textContent = 'Could not confirm the command. Check the chat before retrying.'; }
        finally { button.disabled = false; }
      };
      const form = (action, label, withQuestion = false) => {
        const node = el('form', ''), field = el('label', '', label), input = el('textarea', ''); input.required = true; field.append(input);
        let question;
        if (withQuestion) { const q = el('label', '', 'Question ID'); question = el('input', ''); question.required = true; q.append(question); node.append(q); }
        const button = el('button', '', label); button.type = 'submit'; node.append(field, button);
        node.onsubmit = event => { event.preventDefault(); if (!input.value.trim() || button.disabled) return; void send(action, input.value, question?.value, button); };
        return node;
      };
      for (const action of ['pause', 'resume', 'stop']) { const button = el('button', '', action[0].toUpperCase() + action.slice(1)); button.type = 'button'; button.onclick = () => void send(action, undefined, undefined, button); panel.append(button); }
      for (const question of Array.isArray(order.questions) ? order.questions : []) {
        if (typeof question.id !== 'string' || typeof question.text !== 'string') continue;
        const node = form('answer', `Answer: ${question.text}`); node.onsubmit = event => { event.preventDefault(); const input = node.querySelector('textarea'), button = node.querySelector('button'); if (input.value.trim() && !button.disabled) void send('answer', input.value, question.id, button); }; panel.append(node);
      }
      panel.append(form('steer', 'Steer (at checkpoint)'));
      panel.append(status); item.append(panel);
    }
    item.append(goal, meta, ...(ask ? [ask] : []), ...(details ? [details] : []), row); ul.append(item);
  }
  for (const key of expanded.keys()) if (!keep.has(key)) expanded.delete(key);
  root.append(head, ul);
}
