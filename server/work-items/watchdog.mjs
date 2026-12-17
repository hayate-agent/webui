// Pure scheduling: no network or model calls inside a board transaction.
export function currentSession(task) {
  return task.sessions?.find(s => s.assignment === task.board.assignment && task.assignees.includes(`agent:${s.agent}`));
}

// Freeze the legacy baseline before the first comment. Only transitions and
// material evidence advance this clock, not a notification or a new deadline.
export const progressAt = task => task.board.progressAt ?? task.updatedAt;
export const revision = task => `${task.board.assignment}:${progressAt(task)}`;

export function unresolvedTerminal(task) {
  const terminal=task.board.terminal;
  return terminal && terminal.assignment===task.board.assignment && !terminal.decision;
}

export function observedState(t,now){
  const e=t.board.execution;
  if(!e || e.assignment!==t.board.assignment || e.event!==currentSession(t)?.event)return 'unknown';
  const age=now-Date.parse(e.observedAt);
  return age>=0 && age<180000 ? e.snapshot.state : 'unknown';
}

export function staleCards(rows, now, interval, plan) {
  const idle = plan.free > 0 && ![...plan.decisions.values()].some(d => d.worker) && !rows.some(t => t.board && !t.board.planning &&
    ['in_progress','review'].includes(t.nativeStatus));
  return rows.filter(t => {
    if (!t.board || t.completed || t.nativeStatus === 'rejected') return false;
    if (t.board.reviewQueue || t.board.alert?.question || observedState(t,now)==='running') return false;
    if (unresolvedTerminal(t) || t.board.followUp?.at <= now) return true;
    if (t.nativeStatus==='blocked' && t.board.followUp) return false;
    if (now - Date.parse(progressAt(t)) < interval) return false;
    if (t.nativeStatus !== 'ready') return ['in_progress','review','blocked'].includes(t.nativeStatus);
    const decision = plan.decisions.get(t.id);
    return idle || (!decision?.waits.start.length && !t.board.awaitingIntegration);
  });
}

export function nextInspection(task, prior, now, interval, observations) {
  const session = currentSession(task);
  const terminal = unresolvedTerminal(task) || (session && observations.get(session.event) === true);
  const follow = task.board.followUp?.at <= now;
  const state = terminal ? 'terminal without transition' : follow ? 'follow-up due' :
    !task.assignees.length ? 'unassigned' : !session ? 'no receipt' : 'activity unconfirmed';
  const key = revision(task);
  const previous = prior.seen[task.id];
  const last = typeof previous === 'string' ? {revision:previous, at:prior.at, count:1} : previous;
  const unchanged = last?.revision === key;
  const count = unchanged ? last.count : 0;
  const at = unchanged && !(terminal && !last.terminal) ? last.at + interval * Math.min(24, 3 ** count) : Date.parse(progressAt(task)) + interval;
  const urgent = terminal && !(unchanged && last.terminal);
  return {task, at:urgent ? now : follow ? task.board.followUp.at : at,
    next:{revision:key,state,terminal:Boolean(terminal || (unchanged && last.terminal)),at:now,count:Math.min(4,count+1)}};
}

// A reminder owns only the exact decisions it was issued for. Legacy prompts
// contained the task IDs; do not extend their lock to the entire project.
export function inspectionClaims(reminder, rows) {
  return reminder.board.claims ?? rows.filter(t => !t.board?.reminder && t.board &&
    Date.parse(progressAt(t)) <= Date.parse(progressAt(reminder)) && reminder.description?.includes(`${t.id} (`)).map(t => ({id:t.id, revision:revision(t)}));
}

// A reminder owns its inspection, not the underlying assignment. Only a fresh,
// exact host receipt can retire that attempt. Never infer safety from silence.
export function retryInspection(reminder, rows, snapshot, owner) {
  const d=snapshot?.direct;
  if (!reminder.board.reminder || reminder.completed || reminder.board.superseded || reminder.board.attempt>=2 ||
      snapshot?.settled!==true || d?.effects!=='clear' || snapshot.state!=='blocked' || snapshot.reasons?.length!==0 ||
      !snapshot.counts || !['running','ready','paused','blocked','completed','cancelled'].every(k=>snapshot.counts[k]===0) ||
      !(d.state==='interrupted' || d.state==='unavailable' && d.recovered===true)) return false;
  // A result already recorded on the card wins even if the chat later failed.
  if (reminder.comments.slice(reminder.board.reviewStart??0).some(c=>c.author===owner || c.author==='operator')) return false;
  const claims=inspectionClaims(reminder,rows);
  return claims.length>0 && claims.every(c=>rows.some(t=>t.id===c.id && t.board && !t.completed && !t.board.alert?.question && revision(t)===c.revision));
}
