/** Stable host identity and lifecycle facts. Never derive connection from busy/idle or poll timing. */
export function lifecyclePresentation(value) {
  const core = value?.core;
  if (typeof core?.version !== 'string') return { label: '', detail: '' };
  const previous = value.previous;
  const changed = previous && (previous.version !== core.version || previous.revision !== core.revision);
  const states = { starting: 'Starting', restarting: 'Restarting', stopping: 'Stopping' };
  const updates = { available: 'Update available', preparing: 'Updating', prepared: 'Update ready', failed: 'Update failed' };
  const event = states[value.state] ?? updates[value.update?.phase] ?? (changed ? 'Updated' : previous ? 'Restarted' : '');
  const date = Number.isFinite(value.startedAt) ? new Date(value.startedAt).toLocaleString() : '';
  return {
    label: `Core ${core.version}${event ? ` · ${event}` : ''}`,
    detail: [`Core ${core.version}${core.revision ? ` (${core.revision})` : ''}`, date ? `Started: ${date}` : '', previous ? `Previous: ${previous.version}${previous.revision ? ` (${previous.revision})` : ''}` : '', updates[value.update?.phase] ?? states[value.state] ?? 'Running'].filter(Boolean).join('\n'),
  };
}

export function setText(element, text) { if (element.textContent !== text) element.textContent = text; }
