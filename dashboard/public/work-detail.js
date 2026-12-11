// Detail of ONE run of the Agents panel: the full goal, state, source, last update and EVERY step with its full text, state and model.
// The side panel shows only the head and a few steps; this view is where the operator reads everything. Display only.
import { statusIcon, STATE_TEXT, sourceName, runModel } from './work-panel.js';
import { stepState } from './work-order.js';
import { renderUnresolvedActions } from './work-unresolved-actions.js';

const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const stamp = at => at ? new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' }) : '';
const iconed = (state, label) => { const icon = statusIcon(state); icon.removeAttribute('aria-hidden'); icon.setAttribute('role', 'img'); icon.setAttribute('aria-label', label); return icon; };

/** Fill `root` with the run. `record` undefined = the run is no longer listed (finished and rotated out, or the chat has none). */
const opened = new WeakMap();   // detail root -> ids of the steps whose output the operator opened (the view is redrawn by every poll)
export function renderWorkDetail(root, record, { loadStep } = {}) {
  const openIds = opened.get(root) ?? new Set(); opened.set(root, openIds);
  root.replaceChildren(); root.classList.add('work-detail');
  if (!record) { root.append(el('p', 'work-detail-gone', 'This run is no longer listed by the agent.')); return; }
  root.dataset.state = record.state;
  const state = record.jobState ?? STATE_TEXT[record.state] ?? record.state, head = el('div', 'work-detail-head');
  const source = record.backgroundJob ? 'Background job' : record.source === 'job-run' ? 'Job run' : sourceName(record.source);
  head.append(iconed(record.state, state), el('span', 'work-detail-state', state), el('span', 'work-detail-source', source));
  if (runModel(record)) head.append(el('span', 'work-detail-model', runModel(record)));
  if (record.updatedAt) head.append(el('span', 'work-detail-time', `updated ${stamp(record.updatedAt)}`));
  root.append(head);
  root.append(el('div', 'work-detail-goal', record.goal || sourceName(record.source)));
  renderUnresolvedActions(root, record.unresolvedActions);
  const done = record.tasks.filter(task => task.state === 'completed').length;
  root.append(el('div', 'work-detail-heading', record.tasks.length ? `Steps · ${done}/${record.tasks.length + (record.hiddenTasks || 0)} done` : 'No steps recorded'));
  const list = el('ol', 'work-detail-steps');
  for (const task of record.tasks) {
    const state = stepState(record, task), label = STATE_TEXT[state] ?? state;
    const row = el('li', 'work-detail-step'); row.dataset.state = state;
    const text = el('div', 'work-detail-step-text'); text.append(el('div', 'work-detail-step-label', task.label));
    const meta = [label, task.model ? task.model.split('/').at(-1) : '', task.reasoning ?? ''].filter(Boolean).join(' · ');
    text.append(el('div', 'work-detail-step-meta', meta));
    row.append(iconed(state, label), text); list.append(row);
    // A step of the agent's own turn can be opened: what it was asked and what it answered, as text (never as markup).
    if (loadStep && record.source === 'turn') {
      const open = el('button', 'work-detail-step-open', 'Show output'); open.type = 'button'; open.setAttribute('aria-expanded', 'false');
      const output = el('div', 'work-detail-output'); output.hidden = true;
      open.onclick = async () => {
        if (!output.hidden) { output.hidden = true; openIds.delete(task.id); open.textContent = 'Show output'; open.setAttribute('aria-expanded', 'false'); return; }
        output.hidden = false; openIds.add(task.id); open.textContent = 'Hide output'; open.setAttribute('aria-expanded', 'true');
        output.replaceChildren(el('div', 'work-detail-output-note', 'Loading…'));
        try {
          const step = await loadStep(record, task);
          output.replaceChildren();
          if (step?.input) { output.append(el('div', 'work-detail-output-label', 'Asked'), el('pre', 'work-detail-output-text', step.input)); }
          output.append(el('div', 'work-detail-output-label', 'Answer'), el('pre', 'work-detail-output-text', step?.output || (task.state === 'running' ? 'No output yet.' : 'No output.')));
          if (step?.truncated) output.append(el('div', 'work-detail-output-note', 'The output was cut off.'));
        } catch { output.replaceChildren(el('div', 'work-detail-output-note', 'The agent no longer has this step.')); }
      };
      text.append(open, output);
      if (openIds.has(task.id)) open.onclick();   // still open after a redraw
    }
  }
  root.append(list);
  if (record.hiddenTasks) root.append(el('div', 'work-detail-more', `+${record.hiddenTasks} more steps are not shown`));
}
