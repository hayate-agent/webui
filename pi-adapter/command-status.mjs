import { randomUUID } from 'node:crypto';

// Display only. Neither turn admission nor workflow authorization depends on this log.
export function commandStatus(log) {
 const sessions = new Map();
 const terminal = new Set(['completed','blocked','failed','cancelled','unknown']);
 function report(id, data) {
  if (!data || typeof data.command !== 'string' || !/^[\w.:-]{1,80}$/.test(data.command) ||
      typeof data.runId !== 'string' || !/^[\w.:-]{1,200}$/.test(data.runId) ||
      !Number.isSafeInteger(data.seq) || data.seq < 1 ||
      !terminal.has(data.state) && !['accepted','running','waiting','input'].includes(data.state)) return;
  const rows = sessions.get(id) ?? [];
  const previous = rows.find(row => row.runId === data.runId);
  if (previous && (previous.seq >= data.seq || previous.command !== data.command || terminal.has(previous.state))) return;
  const at = Date.now();
  const row = { runId:data.runId, command:data.command, seq:data.seq, state:data.state, at,
   started:previous?.started ?? at, phase:typeof data.phase === 'string' ? data.phase.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,120) : '' };
  if (Number.isSafeInteger(data.total) && data.total > 0 && Number.isSafeInteger(data.done) && data.done >= 0 && data.done <= data.total)
   Object.assign(row,{done:data.done,total:data.total});
  row.steps = [...(previous?.steps ?? [])];
  if (row.phase && row.steps.at(-1) !== row.phase) row.steps = [...row.steps,row.phase].slice(-8);
  sessions.delete(id);
  const next = [...rows.filter(item => item !== previous),row];
  if (next.length > 12) {
   const index = next.findIndex(item => item !== row && terminal.has(item.state));
   next.splice(Math.max(0,index),1);
  }
  sessions.set(id,next);
  if (sessions.size > 256) sessions.delete(sessions.keys().next().value);
  try { log.append(id,'command.status',row); } catch { /* recover on snapshot */ }
 }
 return {
  report,
  active(id) { return sessions.get(id)?.some(row => !terminal.has(row.state)); },
  page(id) { return sessions.has(id) ? { commands:sessions.get(id) } : {}; },
  summary(id) {
   const rows = sessions.get(id);
   const command = rows?.findLast(row => !terminal.has(row.state)) ?? rows?.at(-1);
   return command ? { command:{ command:command.command, runId:command.runId, seq:command.seq, state:command.state } } : {};
  },
  start(id,command) {
   const runId = randomUUID(); let seq = 0;
   return (state,phase) => report(id,{command,runId,seq:++seq,state,phase});
  },
 };
}
