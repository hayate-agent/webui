// "+N older" of the Agents panel: every finished run the agent still lists, newest first, with its end time. A click opens the run.
import { STATE_TEXT, sourceName, runModel, statusIcon } from './work-panel.js';
import { whenText } from './work-time.js';

const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
/** Fill `root` with the list; `pick(record)` is called for the chosen run. */
export function renderRunList(root, records, pick) {
  root.replaceChildren(); root.classList.add('work-history');
  if (!records.length) { root.append(el('p', 'work-history-empty', 'No finished runs are listed by the agent.')); return; }
  const list = el('ul', 'work-history-list');
  for (const record of records) {
    const item = el('li'), button = el('button', 'work-history-item'); button.type = 'button'; button.dataset.workId = record.id;
    const icon = statusIcon(record.state); icon.setAttribute('role', 'img'); icon.removeAttribute('aria-hidden'); icon.setAttribute('aria-label', STATE_TEXT[record.state] ?? record.state);
    const lines = el('span', 'work-history-lines');
    const meta = el('span', 'work-history-meta', [whenText(record.updatedAt), STATE_TEXT[record.state] ?? record.state, runModel(record) || sourceName(record.source)].filter(Boolean).join(' · '));
    const goal = el('span', 'work-history-goal', record.goal || 'No task summary');
    lines.append(meta, goal); button.append(icon, lines); button.onclick = () => pick(record); item.append(button); list.append(item);
  }
  root.append(list);
  root.append(el('p', 'work-history-note', `${records.length} finished run${records.length === 1 ? '' : 's'} listed by the agent.`));
}
