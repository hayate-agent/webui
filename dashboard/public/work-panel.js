// "Agents" panel: the work of the open chat (its steps, router and subagent runs) in a column on the RIGHT of the chat.
// Each run is a two-line head (model / reasoning + state, then the task summary) followed by at most MAX_STEPS step lines; a click
// anywhere on the run (or its "+N more" line) opens the detail with ALL steps. It appears only when the agent announces
// `work-list-v1` AND there is something to show, and polls only while the chat is open and the tab is visible.
import { stageButtonClass } from './ui/button-class.js';
import { iconAction } from './icon-action.js';
import { isMainThread, visibleWork, cardState, stepState, panelSections, orderOfRun } from './work-order.js';
import { layoutKey } from './layout-state.js';
import { whenText, finishedRuns } from './work-time.js';
export { isMainThread, visibleWork };

export const WORK_FEATURE = 'work-list-v1';
const POLL_MS = 4000;
import { observation, staleNotice } from './work-freshness.js';
/** Step lines shown under the head of a run; the rest is in the detail view. */
export const MAX_STEPS = 6;
// Status as a SYMBOL (one small SVG per state), the word only for screen readers and the tooltip.
const ICONS = {
  pending: ['circle'], running: ['spinner'], completed: ['check'], failed: ['cross'], blocked: ['stop'],
  active: ['spinner'], open: ['dot'], returned: ['check'], interrupted: ['stop'],
};
const SHAPES = {
  circle: [['circle', { cx: 8, cy: 8, r: 5.5 }]],
  dot: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['circle', { cx: 8, cy: 8, r: 2, fill: 'currentColor', stroke: 'none' }]],
  spinner: [['path', { d: 'M8 2.5a5.5 5.5 0 1 1-5.5 5.5' }]],
  check: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M5.6 8.2l1.7 1.7 3.2-3.5' }]],
  cross: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M6 6l4 4M10 6l-4 4' }]],
  stop: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M8 5v3.4M8 10.8v.1' }]],
};
export const STATE_TEXT = { pending: 'waiting', running: 'running', completed: 'done', failed: 'failed', blocked: 'blocked', active: 'running', open: 'open', returned: 'finished', interrupted: 'interrupted' };
export const sourceName = source => source === 'main' ? 'Main' : source === 'subagent' ? 'Subagent' : source === 'turn' ? 'Current turn' : 'Router';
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
export const summary = records => {
  const tasks = (Array.isArray(records) ? records : []).filter(record => record.state === 'active').flatMap(record => record.tasks);
  const running = tasks.filter(task => task.state === 'running').length, done = tasks.filter(task => task.state === 'completed').length;
  // These are the STEPS (tool calls) of the running turns, not agents: say so.
  return tasks.length ? `Steps: ${running} running · ${done}/${tasks.length} done` : '';
};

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

export function createWorkPanel({ fetchWork, supported, showDetail, controlOrder, canControlOrders = () => false, confirmOrder = async () => true, canStopTurn = () => false, stopTurn = async () => ({}), showOlder, layout, onChange }) {
  // NOT an <aside>: mobile.css turns every <aside> into the slide-in navigation drawer.
  const element = el('section', 'work-panel'); element.hidden = true; element.setAttribute('aria-label', 'Agents and work');
  const bar = el('div', 'work-panel-bar'), title = el('span', 'work-panel-title', 'Agents'), count = el('span', 'work-panel-count');
  const toggle = el('button', stageButtonClass, 'Hide'); toggle.type = 'button';
  bar.append(title, count, toggle);
  // Wide screens: a hidden panel takes no room at all; its symbol in the dock shows it again. Narrow screens keep the bar above the chat.
  const body = el('div', 'work-panel-body'); element.append(bar, body);
  // Narrow screens have no room beside the chat: the panel starts folded (bar with the count only) and sits above the chat.
  let detail, detailId;   // the open detail view of one run (kept up to date by every poll)
  // Order commands per chat+order: pending while sent (buttons stay disabled across re-renders), then a short note for some seconds.
  const orderNotes = new Map();   // `${key}\u0000${orderId}` -> { pending: boolean, note: string, until: number }
  const closeDetail = () => { const open = detail; detail = detailId = undefined; open?.close?.(); };
  const select = record => { closeDetail(); detailId = record.id; detail = showDetail?.(record, () => { if (detailId === record.id) detail = detailId = undefined; }); };
  // The default: shown on wide screens, folded on narrow ones. The operator's own choice for THIS chat wins and is remembered.
  const narrow = () => typeof matchMedia === 'function' && matchMedia('(max-width: 999px)').matches;
  const initial = chatKey => layout?.get(layoutKey(chatKey)) ?? narrow();
  let key, timer, ager, collapsed = narrow(), token = 0, last = [], okAt = 0, failures = 0;
  const draw = () => {
    const { active } = visibleWork(last), { sections, hidden, runs } = panelSections(last);
    if (detailId !== undefined) detail?.update?.(last.find(record => record.id === detailId));
    element.hidden = !last.length;
    const seen = observation({ now: Date.now(), okAt, failures }), stale = seen.stale && last.length > 0;
    element.dataset.stale = stale ? 'true' : 'false';
    element.classList.toggle('is-collapsed', collapsed); toggle.textContent = collapsed ? 'Show' : 'Hide';
    count.textContent = stale ? 'no answer' : summary(last) || (active.length ? `${active.length} open` : ''); count.title = stale ? staleNotice(seen.since) : count.textContent;
    body.replaceChildren();
    if (collapsed) return;
    if (stale) { const note = el('div', 'work-panel-stale', staleNotice(seen.since)); note.setAttribute('role', 'status'); body.append(note); }
    const section = (heading, records) => {
      if (!records.length) return;
      body.append(el('div', 'work-panel-heading', heading));
      for (const record of records) {
        const card = el('section', 'work-card'); card.dataset.state = cardState(record); card.dataset.workId = record.id; if (stale) card.dataset.stale = 'true';
        const main = isMainThread(record); if (main) { card.classList.add('work-card-main'); card.dataset.role = 'main'; }
        // TWO lines per run: model / reasoning + state, then the task summary (symbol + goal); under it at most MAX_STEPS steps.
        const look = cardState(record), source = sourceName(record.source), model = runModel(record), stateText = STATE_TEXT[look] ?? look; const shownState = stale && (record.state === 'active' || record.state === 'running') ? `last seen: ${stateText}` : stateText;
        const head = el('button', 'work-card-head'); head.type = 'button'; head.title = `${source} · ${stateText}${model ? ` · ${model}` : ''} - show all steps`; head.setAttribute('aria-haspopup', 'dialog');
        card.onclick = () => select(record);   // a click or Enter on the head button bubbles up to the card
        const mark = statusIcon(look); mark.setAttribute('role', 'img'); mark.removeAttribute('aria-hidden'); mark.setAttribute('aria-label', stateText);
        const meta = el('span', 'work-card-meta'); if (main) meta.append(mainMark());
        meta.append(el('span', 'work-card-model', model || source), el('span', 'work-card-state', shownState));
        // A finished run says WHEN it ended (the time of its last update).
        const finishedAt = look === 'active' || look === 'open' ? '' : whenText(record.updatedAt);
        if (finishedAt) { const when = el('time', 'work-card-time', finishedAt); when.dateTime = new Date(record.updatedAt).toISOString(); when.title = new Date(record.updatedAt).toLocaleString(); meta.append(when); }
        const goal = el('span', 'work-card-goal', record.goal || 'No task summary'); if (record.goal) goal.title = record.goal;
        const lines = el('span', 'work-card-lines'); lines.append(meta, goal);
        head.append(mark, lines); card.append(head);
        // A run names the order it worked on (by ID); it shows that order's request, not the order's state.
        const linked = record.kind === 'run' ? orderOfRun(record, last) : undefined;
        if (linked?.goal) { const of = el('div', 'work-card-order', `Order: ${linked.goal}`); of.title = linked.goal; card.append(of); }
        // An operator order: what the agent is doing with it now, and Start / Stop (the agent offers only what applies).
        if (record.runtime) { const runtime = el('div', 'work-card-runtime', record.runtime); runtime.title = record.runtime; card.append(runtime); }
        // The question a paused order waits on, in full: the operator answers it in the chat.
        if (typeof record.question === 'string' && record.question) { const ask = el('div', 'work-card-question', record.question); ask.title = 'Answer in the chat'; card.append(ask); }
        const actions = orderActions(record, controlOrder && canControlOrders(key));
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
        for (const task of steps) {
          const row = el('li', 'work-task'), taskState = stepState(record, task); row.dataset.state = taskState;
          const taskModel = task.model ? task.model.split('/').at(-1) + (task.reasoning ? ` · ${task.reasoning}` : '') : '';
          row.title = [task.label, STATE_TEXT[taskState] ?? taskState, taskModel].filter(Boolean).join(' · ');
          const symbol = statusIcon(taskState); symbol.setAttribute('role', 'img'); symbol.removeAttribute('aria-hidden'); symbol.setAttribute('aria-label', STATE_TEXT[taskState] ?? taskState);
          row.append(symbol, el('span', 'work-task-label', task.label));
          list.append(row);
        }
        if (more > 0) { const rest = el('li', 'work-task-more'); const open = el('button', 'work-task-more-button', `+${more} more · show all`); open.type = 'button'; rest.append(open); list.append(rest); }
        card.append(list); body.append(card);
      }
    };
    for (const { heading, records } of sections) section(heading, records);
    if (hidden) {
      const more = el('div', 'work-panel-more');
      if (showOlder) {
        const open = el('button', 'work-task-more-button', `+${hidden} older`); open.type = 'button'; open.dataset.workOlder = 'true';
        open.onclick = () => showOlder(finishedRuns(runs), select); more.append(open);
      } else more.textContent = `+${hidden} older`;
      body.append(more);
    }
  };
  const render = () => { draw(); onChange?.(); };
  const setCollapsed = flag => { collapsed = flag; if (key !== undefined) layout?.set(layoutKey(key), flag); render(); };
  toggle.onclick = () => setCollapsed(!collapsed);
  const poll = async () => {
    const mine = ++token, current = key;
    try {
      const result = await fetchWork(current);
      if (mine !== token || key !== current) return; // another chat was opened meanwhile
      last = Array.isArray(result?.records) ? result.records : []; okAt = Date.now(); failures = 0;
    } catch { if (mine !== token || key !== current) return; failures++; /* keep the list, but it is marked as out of date once the agent stays silent */ }
    render();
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
      token++; stop(); closeDetail(); key = supported(next) ? next : undefined; last = []; okAt = 0; failures = 0; collapsed = initial(key); render();
      if (key !== undefined) { void poll(); loop(); }
    },
    refresh() { if (key !== undefined && !document.hidden) void poll(); },
    get state() {
      const seen = observation({ now: Date.now(), okAt, failures }), { active } = visibleWork(last);
      const running = last.some(record => record.state === 'active' && record.tasks?.some(task => task.state === 'running'));
      const status = seen.stale && last.length > 0 ? 'stale' : running ? 'running' : active.length ? 'open' : undefined;
      return { key, records: last, collapsed, hidden: element.hidden, detail: detailId, status, summary: summary(last), finished: finishedRuns(last).length };
    },
    setCollapsed,
    /** Folded as the DEFAULT of a chat without a choice of its own (nothing is stored: the operator's later choice wins). */
    foldByDefault() { if (key !== undefined && !collapsed && layout?.get(layoutKey(key)) === undefined) { collapsed = true; render(); return true; } return false; },
    /** The list of every finished run (the dock's "older runs" symbol). */
    showFinished() { if (showOlder) showOlder(finishedRuns(panelSections(last).runs), select); },
  };
}
