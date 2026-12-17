// "Agents" panel: the work of the open chat (its steps, router and subagent runs) in a column on the RIGHT of the chat.
// Each run is a two-line head (model / reasoning + state, then the task summary) followed by at most MAX_STEPS step lines; a click
// anywhere on the run (or its "+N more" line) opens the detail with ALL steps. It appears only when the agent announces
// `work-list-v1` AND there is something to show, and polls only while the chat is open and the tab is visible.
import { stageButtonClass } from './ui/button-class.js';
import { iconAction } from './icon-action.js';
import { isMainThread, visibleWork, cardState, stepState, panelSections, orderOfRun, isLegacyChatOrder, summary, headerCount, parallelActivity, dispatchChecklists, stepLabel } from './work-order.js';
import { layoutKey } from './layout-state.js';
import { whenText, finishedRuns } from './work-time.js';
export { isMainThread, visibleWork, summary };

export const WORK_FEATURE = 'work-list-v1';
const POLL_MS = 4000;
import { observation, staleNotice } from './work-freshness.js';
/** Step lines shown under the head of a run; the rest is in the detail view. */
export const MAX_STEPS = 6;
// Status as a SYMBOL (one small SVG per state), the word only for screen readers and the tooltip.
const ICONS = {
  pending: ['circle'], running: ['spinner'], completed: ['check'], failed: ['cross'], blocked: ['stop'],
  active: ['spinner'], open: ['dot'], 'in-progress': ['dot'], returned: ['check'], interrupted: ['stop'],
};
const SHAPES = {
  circle: [['circle', { cx: 8, cy: 8, r: 5.5 }]],
  dot: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['circle', { cx: 8, cy: 8, r: 2, fill: 'currentColor', stroke: 'none' }]],
  spinner: [['path', { d: 'M8 2.5a5.5 5.5 0 1 1-5.5 5.5' }]],
  check: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M5.6 8.2l1.7 1.7 3.2-3.5' }]],
  cross: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M6 6l4 4M10 6l-4 4' }]],
  stop: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M8 5v3.4M8 10.8v.1' }]],
};
export const STATE_TEXT = { pending: 'waiting', running: 'running', 'in-progress': 'plan item in progress', completed: 'done', failed: 'failed', blocked: 'blocked', active: 'running', open: 'open', returned: 'finished', interrupted: 'interrupted' };
export const sourceName = source => source === 'main' ? 'Main' : source === 'subagent' ? 'Subagent' : source === 'worker' ? 'Worker' : source === 'turn' ? 'Current turn' : 'Dispatcher';
/** The mark of the main thread: a small star in front of the model (a symbol, so the model name keeps its room). */
const mainMark = () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('class', 'work-card-role'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Main thread');
  const title = document.createElementNS('http://www.w3.org/2000/svg', 'title'); title.textContent = 'Main thread'; svg.append(title);
  shape.setAttribute('d', 'M8 1.6l1.9 4.2 4.5.5-3.4 3 1 4.5L8 11.5 4 13.8l1-4.5-3.4-3 4.5-.5z'); svg.append(shape);
  return svg;
};
export const statusIcon = state => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('class', 'work-icon'); svg.setAttribute('aria-hidden', 'true'); svg.dataset.icon = (ICONS[state] ?? ICONS.pending)[0];
  for (const [tag, attributes] of SHAPES[(ICONS[state] ?? ICONS.pending)[0]]) { const shape = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, String(value)); svg.append(shape); }
  return svg;
};

/** Model and reasoning of a run: its own, else the running step's, else the newest step that names one. */
export function runModel(record) {
  const tasks = Array.isArray(record?.tasks) ? record.tasks : [];
  const source = record?.model ? record : tasks.findLast(task => task.state === 'running' && task.model) ?? tasks.findLast(task => task.model);
  if (!source?.model) return '';
  return source.model.split('/').at(-1) + (source.reasoning ? ` · ${source.reasoning}` : '');
}
/** The steps that stay visible: a window of MAX_STEPS that ends at the step in progress - the last running one, else the first waiting
 * one (todos), else the newest step (a finished run shows how it ended). */
export function shownSteps(tasks, max = MAX_STEPS) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length <= max) return list;
  let focus = list.findLastIndex(task => task.state === 'running');
  if (focus < 0) focus = list.findIndex(task => task.state === 'pending');
  if (focus < 0) focus = list.length - 1;
  const end = Math.max(max, focus + 1);
  return list.slice(end - max, end);
}

const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };

export const ORDER_FEATURE = 'order-control-v1';
export const ORDER_LABEL = { start: 'Start', stop: 'Stop work', done: 'Close order' };
/** What each order button does, in words (tooltip; the buttons are otherwise unexplained). */
export const ORDER_HELP = { start: 'Let the agent continue working on this order', stop: 'The agent stops working on this order; it stays open and can be started again', done: 'Close this order for good (it can be reopened with /orders reopen)' };
export const ORDER_ASK = { done: 'Close this order? The agent stops working on it and marks it as finished. You can reopen it with /orders reopen.' };
/** The order controls of a record: only an order record of an agent with `order-control-v1`, only the actions the agent offers for it. */
export const orderActions = (record, canControl) => canControl && typeof record?.orderId === 'string' && Array.isArray(record.actions)
  ? record.actions.filter(action => action === 'start' || action === 'stop' || action === 'done') : [];

/** A card gets "Stop" when it is the live turn of the chat (the main thread, state `active`) and the agent can stop turns: it stops that ONE turn. */
export const canStopCard = (record, canStop) => canStop === true && record?.state === 'active' && isMainThread(record) && !(Array.isArray(record.actions) && record.actions.includes('stop'));

export function createWorkPanel({ fetchWork, supported, showDetail, controlOrder, canControlOrders = () => false, confirmOrder = async () => true, canStopTurn = () => false, stopTurn = async () => ({}), layout, onChange, jobs, crons, observePhase }) {
  // NOT an <aside>: mobile.css turns every <aside> into the slide-in navigation drawer.
  const element = el('section', 'work-panel'); element.hidden = true; element.setAttribute('aria-label', 'Agents and work');
  const bar = el('div', 'work-panel-bar'), title = el('span', 'work-panel-title', 'Agents'), count = el('span', 'work-panel-count');
  const toggle = el('button', stageButtonClass, 'Hide'); toggle.type = 'button';
  const create = el('button', stageButtonClass, 'New job'); create.type = 'button';
  const detailRoot = el('div', 'work-panel-inline'); detailRoot.hidden = true;
  create.onclick = () => { closeDetail(); tab = 'jobs'; render(); detailRoot.hidden = false; detail = jobs?.create(key, detailRoot, closeDetail); };
  bar.append(title, count, toggle);
  // Wide screens: a hidden panel takes no room at all; its symbol in the dock shows it again. Narrow screens keep the bar above the chat.
  const body = el('div', 'work-panel-body'); element.append(bar, body, detailRoot);
  // Narrow screens have no room beside the chat: the panel starts folded (bar with the count only) and sits above the chat.
  let detail, detailId;   // the open detail view of one run (kept up to date by every poll)
  // Order commands per chat+order: pending while sent (buttons stay disabled across re-renders), then a short note for some seconds.
  const orderNotes = new Map();   // `${key}\u0000${orderId}` -> { pending: boolean, note: string, until: number }
  // Observe only the running rings. No frame loop, geometry reads or work on unchanged polls.
  const rings = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) target.classList.toggle('in-view', isIntersecting && !document.hidden);
  });
  const watchRings = () => {
    rings.disconnect();
    for (const icon of element.querySelectorAll('.work-icon[data-icon="spinner"]')) {
      if (document.hidden) icon.classList.remove('in-view');
      else rings.observe(icon);
    }
  };
  const closeDetail = () => { const open = detail; detail = detailId = undefined; open?.close?.(); detailRoot.replaceChildren(); detailRoot.hidden = true; watchRings(); };
  const select = record => {
    closeDetail();
    if (record.backgroundJob) { tab = 'jobs'; render(); }
    detailId = record.id; detailRoot.hidden = false;
    detail = showDetail?.(record, closeDetail, detailRoot);
    detailRoot.scrollIntoView({ block: 'nearest' });
    watchRings();
  };
  // The default: shown on wide screens, folded on narrow ones. The operator's own choice for THIS chat wins and is remembered.
  const narrow = () => typeof matchMedia === 'function' && matchMedia('(max-width: 999px)').matches;
  const initial = chatKey => layout?.get(layoutKey(chatKey)) ?? narrow();
  let key, timer, ager, collapsed = narrow(), token = 0, last = [], okAt = 0, failures = 0;
  let tab = 'agents', schedules = [], cronError = false, cron = undefined, cronNotice = '';
  const expanded = new Set();
  // Cards and other pieces of the body are KEPT across draws when what they are drawn from did not change: one changed record redraws one
  // card, a day boundary redraws only the cards whose time text changes. `pieces` = what the last draw used, keyed by role and id.
  let pieces = new Map(), used, wanted;
  const finishedText = record => ['active', 'open', 'queued', 'pending'].includes(cardState(record)) ? '' : whenText(record.updatedAt);
  const put = (parent, node) => { if (!wanted) { parent.append(node); return; } let list = wanted.get(parent); if (!list) wanted.set(parent, list = []); list.push(node); };
  const keep = (id, signature, build) => {
    if (!used || used.has(id)) return build();   // crons view, or the same id twice: built anew, never shared
    const old = pieces.get(id), piece = old && old.signature === signature ? old : { node: build(), signature };
    used.set(id, piece); return piece.node;
  };
  const text = (className, value) => keep(`text\u0000${className}\u0000${value}`, '', () => el('div', className, value));
  // Only nodes that are not where they belong are moved; nodes no longer wanted are removed. Unchanged nodes are never touched.
  // Nodes no longer wanted are removed FIRST: else every later sibling would be moved in front of the stale one (a moved node loses focus).
  const place = (parent, list) => {
    const keepSet = new Set(list);
    for (const child of [...parent.childNodes]) if (!keepSet.has(child)) child.remove();
    let next = parent.firstChild;
    for (const node of list) { if (node === next) next = node.nextSibling; else parent.insertBefore(node, next); }
    while (next) { const stale = next; next = next.nextSibling; stale.remove(); }
  };
  function accordion(label, count) {
    const group = keep(`accordion\u0000${label}`, '', () => {
      const node = el('details', 'work-panel-accordion'); node.open = expanded.has(label);
      node.ontoggle = () => { if (node.isConnected) node.open ? expanded.add(label) : expanded.delete(label); };
      node.append(el('summary', 'work-panel-heading')); return node;
    });
    const summary = group.firstChild; write(summary, 'textContent', `${label} (${count})`); write(group, 'open', expanded.has(label));   // "older runs" opens it
    if (wanted) wanted.set(group, [summary]);
    put(body, group);
    return group;
  }
  const views = () => ['agents', ...(key !== undefined && (jobs?.supported(key) || last.some(record => record.backgroundJob === true)) ? ['jobs'] : []), ...(key !== undefined && crons?.supported(key) ? ['crons'] : [])];
  async function loadCrons(notice = '') {
    const owner = key;
    cronNotice = notice;
    try { const result = await crons.fetch(owner); if (key !== owner) return; schedules = result.jobs ?? []; cronError = false; }
    catch { if (key !== owner) return; cronError = true; }
    render();
  }
  // What the body was last drawn from. The panel is re-drawn by every poll (4 s) and every aging tick (3 s); with the same records, the same
  // stale state and the same view the cards would come out identical, so they are kept as they are (no DOM work, focus and hover stay).
  let drawnSignature, detailSignature, answers = 0;
  const write = (node, name, value) => { if (node[name] !== value) node[name] = value; };
  const draw = () => {
    const { active } = visibleWork(last);
    const jobCards = last.filter(record => record.backgroundJob === true);
    const openJobs = jobCards.filter(record => ['open', 'active'].includes(record.state) && !['ended', 'finished', 'stopped'].includes(record.jobState));
    const live = last.filter(record => !record.backgroundJob && ['active', 'queued', 'pending'].includes(record.state));
    const past = last.filter(record => !record.backgroundJob && !live.includes(record));
    if (detailId !== undefined) {
      // A running run's opened step output is read again with every answer of the agent (it grows without the record changing);
      // a finished run with the same record is not redrawn, and the aging tick never redraws the detail.
      const record = last.find(item => item.id === detailId), running = ['active', 'running', 'open', 'queued', 'pending'].includes(record?.state);
      const signature = JSON.stringify([detailId, record ?? null, running ? answers : 0]);
      if (signature !== detailSignature) { detailSignature = signature; detail?.update?.(record); watchRings(); }
    } else detailSignature = undefined;
    write(create, 'hidden', key === undefined || !jobs?.supported(key));
    write(element, 'hidden', key === undefined);
    const now = Date.now(), seen = observation({ now, okAt, failures }), stale = seen.stale && last.length > 0;
    if (element.dataset.stale !== (stale ? 'true' : 'false')) element.dataset.stale = stale ? 'true' : 'false';
    element.classList.toggle('is-collapsed', collapsed); write(toggle, 'textContent', collapsed ? 'Show' : 'Hide');
    const countText = stale ? 'no answer' : headerCount(last, views().includes(tab) ? tab : 'agents');
    write(count, 'textContent', countText); write(count, 'title', stale ? staleNotice(seen.since) : countText);
    detailRoot.classList.toggle('is-collapsed', collapsed);
    // The views (Agents, Jobs, Crons) are switched in the dock, not in a bar of the panel; a view that is not offered any more falls back to Agents.
    if (!views().includes(tab)) tab = 'agents';
    if (element.dataset.view !== tab) element.dataset.view = tab;
    // Everything the cards below are made of. A note of an order button disappears after its time: only notes still shown count.
    const notes = [...orderNotes].filter(([, note]) => note.pending || note.until >= now).map(([id, note]) => [id, note.pending, note.note]);
    const signature = JSON.stringify([key, collapsed, tab, stale, stale ? seen.since : 0, detailId ?? null, notes, last,
      views(), key !== undefined && jobs?.supported(key) === true, key !== undefined && !!controlOrder && canControlOrders(key) === true, key !== undefined && canStopTurn(key) === true,
      tab === 'crons' ? [schedules, cronError, cronNotice, cron ?? null, token] : 0, new Date(now).toDateString()]);
    if (signature === drawnSignature) return false;
    drawnSignature = signature;
    if (collapsed) { body.replaceChildren(); return true; }
    // The crons view hands the body to the cron detail (it appends itself): that view is drawn whole, as before.
    if (tab === 'crons') { body.replaceChildren(); pieces = new Map(); used = wanted = undefined; }
    else { used = new Map(); wanted = new Map([[body, []]]); }
    if (stale) put(body, keep('stale', staleNotice(seen.since), () => { const note = el('div', 'work-panel-stale', staleNotice(seen.since)); note.setAttribute('role', 'status'); return note; }));
    // What a card shows besides its record: the chat, the stale mark, the open detail, its order notes, what the agent allows, the order it
    // belongs to and its time text (which changes at midnight).
    const shownNote = noteKey => { const note = orderNotes.get(noteKey); return note && (note.pending || note.until >= now) ? [note.pending, note.note] : 0; };
    const cardInputs = record => JSON.stringify([key, record, stale, detailId === record.id, shownNote(`${key}\u0000${record.orderId}`), canStopCard(record, canStopTurn(key)) ? [shownNote(`${key}\u0000turn`)] : false,
      key !== undefined && jobs?.supported(key) === true, !!controlOrder && canControlOrders(key) === true, record.kind === 'run' ? orderOfRun(record, last)?.goal ?? null : null, finishedText(record)]);
    const appendCalls = (list, record, steps) => {
        for (const task of steps) {
          const row = el('li', 'work-task'), taskState = stepState(record, task); row.dataset.state = taskState;
          const taskModel = task.model ? task.model.split('/').at(-1) + (task.reasoning ? ` · ${task.reasoning}` : '') : '';
          row.title = [task.label, STATE_TEXT[taskState] ?? taskState, taskModel].filter(Boolean).join(' · ');
          const symbol = statusIcon(taskState); symbol.setAttribute('role', 'img'); symbol.removeAttribute('aria-hidden'); symbol.setAttribute('aria-label', STATE_TEXT[taskState] ?? taskState);
          row.append(symbol, el('span', 'work-task-label', task.label));
          list.append(row);
        }
    };
    const section = (heading, records, parent = body) => {
      if (!records.length) return;
      if (heading) put(parent, text('work-panel-heading', heading));
      for (const record of records) put(parent, keep(`card\u0000${record.id}`, cardInputs(record), () => {
        const card = el('section', 'work-card'); card.dataset.state = cardState(record); card.dataset.workId = record.id; if (stale) card.dataset.stale = 'true';
        const job = record.backgroundJob === true;
        const main = !job && isMainThread(record); if (main) { card.classList.add('work-card-main'); card.dataset.role = 'main'; }
        // TWO lines per run: model / reasoning + state, then the task summary (symbol + goal); under it at most MAX_STEPS steps.
        const look = cardState(record), source = job ? 'Background job' : record.source === 'job-run' ? 'Job run' : sourceName(record.source), model = runModel(record), stateText = record.jobState ?? (look === 'queued' ? 'queued' : STATE_TEXT[look] ?? look); const shownState = stale && (record.state === 'active' || record.state === 'running') ? `last seen: ${stateText}` : stateText;
        const head = el('button', 'work-card-head'); head.type = 'button'; head.title = `${source} · ${stateText}${model ? ` · ${model}` : ''} - show all steps`; head.setAttribute('aria-expanded', String(detailId === record.id));
        card.onclick = () => select(record);   // a click or Enter on the head button bubbles up to the card
        const mark = statusIcon(look); mark.setAttribute('role', 'img'); mark.removeAttribute('aria-hidden'); mark.setAttribute('aria-label', stateText);
        const meta = el('span', 'work-card-meta'); if (main) meta.append(mainMark());
        const delegated = record.source === 'worker' || record.source === 'router';
        if (delegated && record.dispatchId) card.dataset.dispatchId = record.dispatchId;
        const modelLabel = el('span', 'work-card-model', model || source);
        modelLabel.title = record.model ? `${source} · ${record.model}${record.reasoning ? ` · ${record.reasoning}` : ''}` : source;
        meta.append(modelLabel, el('span', 'work-card-state', shownState));
        // A finished run says WHEN it ended (the time of its last update).
        const finishedAt = finishedText(record);
        if (finishedAt) { const when = el('time', 'work-card-time', finishedAt); when.dateTime = new Date(record.updatedAt).toISOString(); when.title = new Date(record.updatedAt).toLocaleString(); meta.append(when); }
        const goalText = delegated ? [source, record.goal, record.dispatchId && `Dispatch ${record.dispatchId.slice(0, 8)}`].filter(Boolean).join(' · ') : record.goal || 'No task summary';
        const goal = el('span', 'work-card-goal', goalText); if (record.goal) goal.title = goalText;
        const lines = el('span', 'work-card-lines'); lines.append(meta, goal);
        head.append(mark, lines); card.append(head);
        // A run names the order it worked on (by ID); it shows that order's request, not the order's state.
        const linked = record.kind === 'run' ? orderOfRun(record, last) : undefined;
        if (linked?.goal) { const of = el('div', 'work-card-order', `Job: ${linked.goal}`); of.title = linked.goal; card.append(of); }
        // An operator order: what the agent is doing with it now, and Start / Stop (the agent offers only what applies).
        if (job && !stale && jobs?.supported(key) && record.state === 'open' && !['ended', 'finished', 'stopped'].includes(record.jobState)) {
          const row = el('div', 'work-card-actions');
          const button = el('button', stageButtonClass, 'Manage job'); button.type = 'button';
          button.onclick = event => { event.stopPropagation(); select(record); };
          row.append(button); card.append(row);
        }
        if (record.runtime && !record.jobState) { const runtime = el('div', 'work-card-runtime', record.runtime); runtime.title = record.runtime; card.append(runtime); }
        // The question a paused order waits on, in full: the operator answers it in the chat.
        if (typeof record.question === 'string' && record.question) { const ask = el('div', 'work-card-question', record.question); ask.title = 'Answer in the chat'; card.append(ask); }
        const actions = orderActions(record, record.backgroundJob !== true && controlOrder && canControlOrders(key));
        if (actions.length) {
          const row = el('div', 'work-card-actions'), chatKey = key, noteKey = `${key}\u0000${record.orderId}`;
          const state = orderNotes.get(noteKey);
          if (state && !state.pending && state.until < Date.now()) orderNotes.delete(noteKey);
          for (const action of actions) {
            const button = iconAction(action, ORDER_LABEL[action], `${ORDER_LABEL[action]}: ${ORDER_HELP[action]} (/orders ${action} ${record.orderId})`); button.dataset.orderAction = action;
            button.disabled = orderNotes.get(noteKey)?.pending === true;
            button.onclick = async event => {
              event.stopPropagation(); if (button.disabled || orderNotes.get(noteKey)?.pending) return;
              // Finishing closes the order for good: ask first (cancelling sends nothing).
              if (ORDER_ASK[action] && !await confirmOrder(record, action)) return;
              if (orderNotes.get(noteKey)?.pending) return;
              orderNotes.set(noteKey, { pending: true, note: '', until: 0 });
              for (const item of row.querySelectorAll('button')) item.disabled = true;
              let note = '';
              try { const answer = await controlOrder(chatKey, record.orderId, action); note = answer?.refused ? 'Not possible right now' : action === 'start' ? 'Starting…' : action === 'done' ? 'Finishing…' : 'Stopping…'; }
              catch { note = 'Failed - try again'; }
              orderNotes.set(noteKey, { pending: false, note, until: Date.now() + 8000 });
              void poll();
            };
            row.append(button);
          }
          const shown = orderNotes.get(noteKey);
          if (shown?.note) row.append(el('span', 'work-card-action-note', shown.note));
          card.append(row);
        }
        if (canStopCard(record, canStopTurn(key))) {
          const row = el('div', 'work-card-actions'), chatKey = key, noteKey = `${key}\u0000turn`;
          const button = iconAction('interrupt', 'Interrupt', 'Interrupt: stop the answer the agent is writing right now'); button.dataset.turnAction = 'stop';
          button.disabled = orderNotes.get(noteKey)?.pending === true;
          button.onclick = async event => {
            event.stopPropagation(); if (button.disabled) return;
            orderNotes.set(noteKey, { pending: true, note: '', until: 0 }); button.disabled = true;
            let note = '';
            try { await stopTurn(chatKey); note = 'Stopping…'; } catch { note = 'Failed - try again'; }
            orderNotes.set(noteKey, { pending: false, note, until: Date.now() + 8000 }); void poll();
          };
          row.append(button);
          const shown = orderNotes.get(noteKey); if (shown && !shown.pending && shown.until < Date.now()) orderNotes.delete(noteKey);
          else if (shown?.note) row.append(el('span', 'work-card-action-note', shown.note));
          card.append(row);
        }
        const list = el('ul', 'work-card-tasks');
        const steps = shownSteps(record.tasks), more = record.tasks.length - steps.length + (record.hiddenTasks || 0);
        appendCalls(list, record, steps);
        if (more > 0) { const rest = el('li', 'work-task-more'); const open = el('button', 'work-task-more-button', `+${more} more · show all`); open.type = 'button'; rest.append(open); list.append(rest); }
        card.append(list);
        return card;
      }));
    };
    // One dispatch = one checklist of its sub-tasks (step · role · model), instead of one card per worker run.
    const attention = new Set(['checking','held','waiting','retry','paused','blocked','unresolved']);
    const checklist = ({ dispatchId, steps, plan }, parent = body) => put(parent, keep(`dispatch\u0000${dispatchId}`, JSON.stringify([key, steps, plan ?? null, stale]), () => {
      const status = steps.find(step => step.record?.dispatchStatus)?.record.dispatchStatus;
      const labels = new Map([['checking','Report received · checking'], ['held','Assessment stalled · needs clarification'],
        ['waiting','Waiting for evidence'], ['retry','Recheck pending'], ['paused','Paused'], ['blocked','Blocked'],
        ['cancelled','Cancelled'], ['verified','Dispatch verified'], ['expired','Deadline expired'], ['stopped','No longer active'], ['unresolved','Dependency unclear']]);
      const phase = labels.get(status?.phase);
      const pendingReview = phase && status.phase !== 'verified';
      const card = el('section', 'work-card work-dispatch'); card.dataset.dispatchId = dispatchId;
      // Live or not is decided by the real worker runs only: a planned step that never got a run cannot keep a dispatch "active".
      const running = steps.some(step => !step.planned && ['active', 'queued', 'pending'].includes(step.state));
      const earlier = plan?.completedEarlier ?? 0;
      const done = steps.filter(step => step.state === 'returned').length + earlier;
      card.dataset.state = running ? 'active' : steps.some(step => step.state === 'failed') ? 'failed' : steps.some(step => step.state === 'interrupted') ? 'interrupted' : 'returned';
      if (stale) card.dataset.stale = 'true';
      const head = el('div', 'work-card-head'), lines = el('span', 'work-card-lines'), meta = el('span', 'work-card-meta');
      const mode = plan?.mode === 'parallel' ? 'parallel' : plan?.mode === 'sequential' ? 'sequential' : '';
      const source = status?.hostRead ? 'Dispatcher · host read' : mode ? 'Dispatcher · ' + mode : 'Dispatcher';
      const progress = pendingReview ? (stale ? 'Status unknown' : phase) : done + '/' + (steps.length + earlier) + ' sub-tasks done';
      meta.append(el('span', 'work-card-model', source), el('span', 'work-card-state', progress));
      lines.append(meta, el('span', 'work-card-goal', plan?.title || `Dispatch ${dispatchId.slice(0, 8)}`));
      if (plan?.title) lines.title = `Dispatch ${dispatchId}`;
      if (phase && !stale) {
        const reason = Number.isSafeInteger(status.causeStep) ? 'Waiting on step ' + status.causeStep + ' · ' + phase : '';
        const next = Number.isSafeInteger(status.nextAt) && status.nextAt > Date.now() ? 'Next check: ' + new Date(status.nextAt).toLocaleString() : '';
        const info = [reason || (status.phase === 'verified' ? phase : ''), next].filter(Boolean).join(' · ');
        if (info) lines.append(el('span', 'work-card-goal', info));
      }
      if (pendingReview) card.dataset.state = status.phase === 'checking' ? 'active' : 'blocked';
      const mark = statusIcon(stale ? 'pending' : card.dataset.state); head.append(mark, lines); card.append(head);
      const list = el('ol', 'work-card-tasks work-dispatch-steps'); list.setAttribute('aria-label', 'Dispatcher sub-tasks');
      if (earlier) list.append(el('li', 'work-task-more', `+${earlier} earlier ${earlier === 1 ? 'step' : 'steps'} done`));
      for (const step of steps) {
        const look = stale && step.state === 'active' ? 'pending' : step.state === 'returned' ? (pendingReview ? 'returned' : 'completed') : step.state === 'active' ? 'running' : step.state === 'queued' ? 'pending' : step.state;
        const row = el('li', 'work-task work-dispatch-step'); row.dataset.state = look; row.dataset.role = step.role; row.dataset.workId = step.id;
        const words = pendingReview && look === 'returned' ? 'Report received' : STATE_TEXT[look] ?? look;
        const symbol = statusIcon(look); symbol.setAttribute('role', 'img'); symbol.removeAttribute('aria-hidden'); symbol.setAttribute('aria-label', words);
        // "Step 2" (sequential, by plan position) or "Part 2" (parallel member), then what the step does, then role · model.
        const name = `${step.parallel ? 'Part' : 'Step'} ${(Number.isSafeInteger(step.index) ? step.index : step.step) + 1}`;
        const label = el('span', 'work-task-label', step.title ? `${name}: ${step.title}` : name), role = el('span', 'work-dispatch-role', stepLabel(step) || step.role);
        row.title = [name, words, stepLabel(step), step.title ?? step.record?.goal].filter(Boolean).join(' · ');
        if (step.planned) row.dataset.planned = 'true';
        if (!step.record) { const quiet = el('span', 'work-dispatch-open'); quiet.title = row.title; quiet.append(symbol, label, role); row.append(quiet); list.append(row); continue; }
        // A real button: Enter and Space open the step's detail, like the head of every other run.
        const open = el('button', 'work-dispatch-open'); open.type = 'button'; open.title = row.title; open.onclick = () => select(step.record);
        open.append(symbol, label, role); row.append(open); list.append(row);
        if (step.record.state !== 'active' || !Array.isArray(step.record.tasks) || !step.record.tasks.length) continue;
        if (stale) {
          row.append(el('span', 'work-dispatch-role', 'Tool status unknown'));
          continue;
        }
        const tasks = step.record.tasks, liveCalls = tasks.filter(task => task.state === 'running');
        const recent = tasks.filter(task => ['completed', 'failed'].includes(task.state)).reverse();
        const shown = [...liveCalls, ...recent].slice(0, 3);
        if (!shown.length) continue;
        const calls = el('ul', 'work-card-tasks work-dispatch-tools');
        calls.setAttribute('aria-label', name + ' tool calls');
        appendCalls(calls, step.record, shown);
        const more = tasks.length - shown.length + (step.record.hiddenTasks || 0);
        if (more > 0) calls.append(el('li', 'work-task-more', '+' + more + ' more' + (liveCalls.length > 3 ? ' · ' + (liveCalls.length - 3) + ' running' : '')));
        row.append(calls);
      }
      card.append(list);
      return card;
    }));
    if (tab === 'agents') {
      const main = live.filter(isMainThread);
      const dispatches = dispatchChecklists(last.filter(record => !record.backgroundJob));
      const grouped = new Set(dispatches.flatMap(group => group.steps.flatMap(step => step.attempts)));
      const liveDispatches = dispatches.filter(group => group.steps.some(step => live.includes(step.record) || attention.has(step.record?.dispatchStatus?.phase)));
      // Sections without content are not rendered at all. Every other live run (also one with an unknown source) is listed under the
      // workers, so nothing the header counts can be missing below; a dispatch sub-task is listed in its checklist instead.
      const workers = live.filter(record => !isMainThread(record) && record.source !== 'job-run' && !grouped.has(record));
      const pastRuns = past.filter(record => record.source !== 'job-run' && !grouped.has(record));
      const pastDispatches = dispatches.filter(group => !liveDispatches.includes(group));
      // Main is always the first thing: an idle chat that only has open jobs still shows an idle Main, so the jobs never pass for current work.
      put(body, text('work-panel-heading', 'Main thread'));
      if (main.length) section('', main);
      else put(body, text('work-panel-idle', 'No active chat turn'));
      const parallel = parallelActivity(live);
      if (parallel && !stale) put(body, text('work-panel-heading', parallel));
      for (const group of liveDispatches) checklist(group);
      if (workers.length) { put(body, text('work-panel-heading', 'Dispatcher & worker runs')); section('', workers.sort((a, b) => Number(b.source === 'router') - Number(a.source === 'router'))); }
      if (pastDispatches.length) { const group = accordion('Past dispatches', pastDispatches.length); for (const item of pastDispatches) checklist(item, group); }
      if (pastRuns.length) section('', pastRuns, accordion('Past runs', pastRuns.length));
      if (openJobs.length) section('', openJobs, accordion('Open jobs', openJobs.length));
    } else if (tab === 'jobs') {
      if (!create.hidden) put(body, create);
      const current = openJobs.filter(record => ['running', 'queued'].includes(record.jobState));
      const planned = openJobs.filter(record => record.jobState === 'scheduled');
      let shown = false;
      for (const [heading, records] of [['Current', [...current, ...live.filter(record => record.source === 'job-run')]], ['Open', openJobs.filter(record => !current.includes(record) && !planned.includes(record))], ['Planned', planned], ['History', [...jobCards.filter(record => !openJobs.includes(record)), ...past.filter(record => record.source === 'job-run')]]]) {
        if (records.length) { shown = true; section(heading, records); }
      }
      if (!shown) put(body, text('work-panel-idle', 'No jobs'));
    } else {
      if (cronError) body.append(el('div', 'work-panel-stale', 'Could not load schedules.'));
      if (cronNotice) { const status = el('div', 'work-panel-idle', cronNotice); status.setAttribute('role', 'status'); body.append(status); }
      const current = schedules.filter(item => item.running || item.occurrences?.some(run => ['queued', 'running'].includes(run.state)));
      const open = schedules.filter(item => !current.includes(item) && (!item.enabled || item.occurrences?.some(run => ['waiting', 'blocked'].includes(run.state))));
      const planned = schedules.filter(item => item.enabled && !current.includes(item) && !open.includes(item));
      for (const [heading, records] of [['Current', current], ['Open', open], ['Planned', planned]]) {
        if (records.length) body.append(el('div', 'work-panel-heading', heading));
        for (const item of records) {
          const button = el('button', stageButtonClass, item.name); button.type = 'button'; button.setAttribute('aria-expanded', String(cron === item.name));
          button.onclick = () => { cron = cron === item.name ? undefined : item.name; render(); }; body.append(button);
          if (cron === item.name) {
            const owner = key, generation = token;
            crons.detail(body, owner, item, notice => {
              if (token === generation && key === owner && tab === 'crons') return loadCrons(notice);
            }, () => token === generation && key === owner && tab === 'crons');
          }
        }
      }
      const history = schedules.flatMap(item => (item.occurrences ?? []).filter(run => ['completed', 'stopped'].includes(run.state)).map(run => ({ ...run, name: item.name }))).sort((a, b) => b.at - a.at);
      if (history.length) body.append(el('div', 'work-panel-heading', 'History'));
      for (const item of history) body.append(el('div', 'work-panel-idle', `${item.name} · ${item.state} · ${new Date(item.at).toLocaleString()}`));
      if (!schedules.length && !history.length && !cronError && !cronNotice) body.append(el('div', 'work-panel-idle', 'No schedules'));
    }
    if (wanted) { for (const [parent, list] of wanted) place(parent, list); pieces = used; used = wanted = undefined; }
    return true;
  };
  // `onChange` (the dock) only hears of a change: the dock reads the same state as the cards.
  const render = (force = false) => { if (force) drawnSignature = undefined; if (draw()) { watchRings(); onChange?.(); } };
  const setCollapsed = flag => { collapsed = flag; if (key !== undefined) layout?.set(layoutKey(key), flag); render(); };
  toggle.onclick = () => setCollapsed(!collapsed);
  const poll = async () => {
    const mine = ++token, current = key;
    try {
      const result = await fetchWork(current);
      if (mine !== token || key !== current) return; // another chat was opened meanwhile
      last = Array.isArray(result?.records) ? result.records.filter(record => !isLegacyChatOrder(record)) : []; okAt = Date.now(); failures = 0; answers++;
    } catch { if (mine !== token || key !== current) return; failures++; /* keep the list, but it is marked as out of date once the agent stays silent */ }
    render();
    if (observePhase && !failures && !document.hidden && !collapsed && tab === 'agents') {
      const label = body.querySelector('.work-task[data-state="running"] .work-task-label');
      if (label?.getClientRects().length) {
        try { Promise.resolve(observePhase({ phase: 'tool-visible', ms: performance.now() })).catch(() => {}); }
        catch { /* Optional isolated browser measurement only. */ }
      }
    }
  };
  const stop = () => { clearTimeout(timer); timer = undefined; clearInterval(ager); ager = undefined; };
  // A timer callback belongs to ONE open chat: if another chat was opened while it awaited a slow poll, it ends without starting another round.
  // A poll that never answers draws nothing by itself: this tick lets the list grow old on screen.
  const loop = () => { stop(); if (key === undefined) return; const mine = key; ager = setInterval(() => { if (key === mine && !document.hidden) render(); }, 3000); timer = setTimeout(async () => { if (!document.hidden) await poll(); else okAt = okAt ? Date.now() : 0; if (key === mine) loop(); }, POLL_MS); };
  return {
    element,
    /** The open chat changed (or nothing is open: pass undefined). Only agents that announce the feature are asked. */
    open(next) {
      if (next === key) return;
      token++; stop(); closeDetail(); tab = 'agents'; cron = undefined; schedules = []; cronError = false; cronNotice = ''; expanded.clear(); key = supported(next) ? next : undefined; last = []; okAt = 0; failures = 0; collapsed = initial(key); render();
      if (key !== undefined) {
        document.addEventListener('visibilitychange', watchRings);
        void poll(); loop();
      } else {
        document.removeEventListener('visibilitychange', watchRings);
        rings.disconnect();
      }
    },
    refresh() { if (key !== undefined && !document.hidden) void poll(); },
    get state() {
      const seen = observation({ now: Date.now(), okAt, failures }), { active } = visibleWork(last);
      const running = last.some(record => record.state === 'active' && (record.source === 'worker' || record.tasks?.some(task => task.state === 'running')));
      const status = seen.stale && last.length > 0 ? 'stale' : running ? 'running' : active.length ? 'open' : undefined;
      return { key, records: last, collapsed, hidden: element.hidden, detail: detailId, view: tab, views: views(), status, summary: summary(last), finished: finishedRuns(last).length };
    },
    setCollapsed,
    /** Show one view of the panel (the dock's Agents, Jobs and Crons symbols): opens the panel when it is folded. */
    showView(id) {
      if (!views().includes(id)) return;
      if (tab !== id) { closeDetail(); tab = id; cron = undefined; }
      if (collapsed) setCollapsed(false); else render();
      if (id === 'crons') void loadCrons();
    },
    /** Folded as the DEFAULT of a chat without a choice of its own (nothing is stored: the operator's later choice wins). */
    foldByDefault() { if (key !== undefined && !collapsed && layout?.get(layoutKey(key)) === undefined) { collapsed = true; render(); return true; } return false; },
    /** The list of every finished run (the dock's "older runs" symbol). */
    showFinished() { closeDetail(); tab = 'agents'; expanded.add('Past runs'); expanded.add('Past dispatches'); if (collapsed) setCollapsed(false); else render(true); body.querySelector('details[open]')?.scrollIntoView({ block: 'nearest' }); },
  };
}
