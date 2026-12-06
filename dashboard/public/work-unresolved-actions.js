// Render only the public fields, never arbitrary action payloads.
const el = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node; };
export function renderUnresolvedActions(root, value) {
  const unresolved = Array.isArray(value) ? value.filter(action => action && typeof action === 'object') : [];
  if (!unresolved.length) return;
  root.append(el('div', 'work-detail-heading', 'Unresolved actions'));
  const actions = el('ul', 'work-detail-steps');
  for (const action of unresolved) {
    const row = el('li', 'work-detail-step'), text = el('div', 'work-detail-step-text');
    const state = action.state === 'pending' ? 'Pending' : 'Unknown';
    text.append(el('div', 'work-detail-step-label', `${state} · ${typeof action.name === 'string' ? action.name : ''}`));
    text.append(el('div', 'work-detail-step-meta', `Turn: ${typeof action.turnId === 'string' ? action.turnId : ''} · Action: ${typeof action.id === 'string' ? action.id : ''}`));
    row.append(text); actions.append(row);
  }
  root.append(actions);
}
