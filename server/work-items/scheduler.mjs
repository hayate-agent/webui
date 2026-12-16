// Pure admission snapshot. The caller holds the same transaction through assignment + outbox.
export function gates(task, byKey) {
  const result = { start: [], integration: [], acceptance: [] };
  for (const key of task.board.after) {
    const source = byKey.get(key);
    if (source?.completed) continue;
    const type = task.board.dependencies?.find(edge => edge.key === key)?.type ?? 'hard';
    const contract = source?.board?.contract;
    if (!source || source.nativeStatus === 'rejected' || type === 'hard' || (type === 'interface' && !contract)) result.start.push(key);
    if (type === 'integration') result.integration.push(key);
    // Even an accepted interface is not proof of final delivery.
    result.acceptance.push(key);
  }
  return result;
}

export function schedule({ project, cfg, all, rows, permitted, capacity }) {
  const byKey = new Map(rows.map(t => [t.board?.key ?? t.id, t]));
  const occupied = new Set();
  const unisolated = new Set();
  const workers = cfg.workers.map(agent => ({ agent, ...capacity(agent), used: 0, reviewing: 0,
    available: permitted(agent, project) }));
  let used = 0;
  for (const t of all) {
    if (t.completed) continue;
    if (t.nativeStatus==='blocked' && t.board?.workspace) occupied.add(t.board.workspace);
    const local = (t.project ?? 'default') === project;
    if (!local && !t.board) continue;
    const peer = t.board?.peer?.pending;
    if (t.board && !peer && (t.nativeStatus !== 'in_progress' || t.board.planning)) continue;
    if (local && !peer && workers.some(w => t.assignees.includes(`agent:${w.agent}`))) used++;
    if (!peer && t.board?.workspace) occupied.add(t.board.workspace);
    for (const w of workers) {
      if (!t.assignees.includes(`agent:${w.agent}`)) continue;
      if (peer) w.reviewing++;
      else {
        w.used++;
        if (!t.board?.workspace) unisolated.add(w.agent);
      }
    }
  }
  const free = Math.max(0, cfg.limit - used);
  const snapshot = workers.map(w => ({ ...w }));
  const decisions = new Map();
  // A correction unblocks work already under review. Among other cards,
  // prefer prerequisites with open dependents, then ordinary work, then prep.
  const prerequisites = new Set(rows.filter(t=>t.board && !t.completed && t.nativeStatus!=='rejected')
    .flatMap(t=>t.board.after));
  const priority = t => t.board.lastReturn && t.board.implementer ? 0 :
    prerequisites.has(t.board.key) ? 1 : t.board.preparation ? 3 : 2;
  const queue = rows.filter(t => t.board && !t.completed && t.nativeStatus === 'ready')
    .sort((a,b) => priority(a)-priority(b) || a.updatedAt.localeCompare(b.updatedAt) || Number(!!b.board.worker) - Number(!!a.board.worker));
  for (const t of queue) {
    const waits = gates(t, byKey);
    if (t.board.awaitingIntegration) {
      decisions.set(t.id, { waits, reason:'integration' });
      continue;
    }
    const eligible = workers.filter(w => w.available && (!t.board.worker || t.board.worker === w.agent));
    const candidates = eligible.filter(w => w.used < w.implementation && (!w.used || (t.board.workspace && !unisolated.has(w.agent))))
      .sort((a,b) => a.used - b.used);
    const reason = cfg.paused || cfg.archived ? 'paused' : waits.start.length ? 'dependency' :
      used >= cfg.limit ? 'project-limit' : !eligible.length ? 'worker-unavailable' :
      occupied.has(t.board.workspace) ? 'workspace-busy' : !candidates.length ?
        (eligible.some(w => w.used < w.implementation) ? 'isolation-required' : 'worker-limit') : null;
    const decision = { waits, reason };
    if (!reason) {
      const worker = candidates[0];
      decision.worker = worker.agent;
      worker.used++;
      used++;
      if (t.board.workspace) occupied.add(t.board.workspace);
      else unisolated.add(worker.agent);
    }
    decisions.set(t.id, decision);
  }
  return { free, workers: snapshot, decisions, byKey };
}
