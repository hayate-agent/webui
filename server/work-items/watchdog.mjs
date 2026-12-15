// Pure scheduling: no network or model calls inside a board transaction.
export function currentSession(task) {
  return task.sessions?.find(s => s.assignment === task.board.assignment && task.assignees.includes(`agent:${s.agent}`));
}

export function staleCards(rows, now, interval, plan) {
  const idle = plan.free > 0 && ![...plan.decisions.values()].some(d => d.worker) && !rows.some(t => t.board && !t.board.planning &&
    ['in_progress','review'].includes(t.nativeStatus));
  return rows.filter(t => {
    if (!t.board || t.completed) return false;
    if (t.board.followUp) return t.board.followUp.at <= now;
    if (now - Date.parse(t.updatedAt) < interval) return false;
    if (t.nativeStatus !== 'ready') return ['in_progress','review','blocked'].includes(t.nativeStatus);
    const decision = plan.decisions.get(t.id);
    // Include a stranded dependency chain even if every prerequisite is rejected.
    return idle || !decision?.waits.start.length && !t.board.awaitingIntegration;
  });
}

export function nextInspection(task, prior, now, interval, observations) {
  const session = currentSession(task);
  if (task.board.followUp) return {task,at:task.board.followUp.at,
    next:{revision:`${task.board.assignment}:${task.updatedAt}`,state:'follow-up due',at:now,count:1}};
  // Unknown is not proof of failure. Never infer permission to start an order.
  const state = !task.assignees.length ? 'unassigned' : !session ? 'no receipt' :
    observations.get(session.event) === true ? 'terminal without transition' : 'activity unconfirmed';
  const revision = `${task.board.assignment}:${task.updatedAt}`;
  const previous = prior.seen[task.id];
  // Migrate old single-shot reminders; retain the cooldown across restarts.
  const last = typeof previous === 'string' ? { revision: previous, at: prior.at, count: 1 } : previous;
  const unchanged = last?.revision === revision && !(state === 'terminal without transition' && last.state !== state);
  const count = unchanged ? last.count : 0;
  const at = unchanged ? last.at + interval * Math.min(24, 3 ** count) : Date.parse(task.updatedAt) + interval;
  return { task, at, next: { revision, state, at: now, count: Math.min(4, count + 1) } };
}
