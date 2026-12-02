import { readdir, lstat, readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';

/** Work records of ONE PI session (main work, router/subagent runs), as the request-router extension persists them under
 * ~/.pi/agent/router-progress. Display only: nothing here starts, resumes or closes work. Bounded and sanitised: the browser gets
 * at most MAX_RECORDS records of MAX_TASKS tasks, labels cut, control characters removed. `live` is computed here (heartbeat
 * fresh, owner process alive on this host) - the same rule the TUI uses for "aktiv". */
const MAX_RECORDS = 12, MAX_TASKS = 30, MAX_LABEL = 300, LIVE_MS = 8000, FILE_LIMIT = 128_000, SCAN_LIMIT = 400;
const STATES = new Set(['pending', 'running', 'completed', 'failed', 'blocked']);
const clean = (value, length) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, length);

export const progressDirectory = (home = homedir()) => path.join(home, '.pi', 'agent', 'router-progress');

export function projectRecord(raw, { now = Date.now(), host = hostname(), alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } } } = {}) {
  const beat = Date.parse(raw.heartbeatAt ?? '');
  const live = raw.state === 'running' && raw.live === true && raw.ownerHost === host && Number.isInteger(raw.ownerPid) && raw.ownerPid > 0
    && Number.isFinite(beat) && now - beat >= 0 && now - beat <= LIVE_MS && alive(raw.ownerPid);
  return {
    id: clean(raw.id, 80), source: ['main', 'router', 'subagent'].includes(raw.source) ? raw.source : 'main',
    state: live ? 'active' : raw.state === 'returned' ? 'returned' : raw.state === 'interrupted' ? 'interrupted' : 'open',
    ...(typeof raw.goal === 'string' ? { goal: clean(raw.goal, MAX_LABEL) } : {}),
    updatedAt: Date.parse(raw.updatedAt) || 0,
    tasks: raw.tasks.slice(0, MAX_TASKS).map(task => ({ id: clean(task.id, 80), label: clean(task.label, MAX_LABEL), state: STATES.has(task.state) ? task.state : 'pending',
      ...(typeof task.model === 'string' ? { model: clean(task.model, 80) } : {}), ...(typeof task.reasoning === 'string' ? { reasoning: clean(task.reasoning, 16) } : {}) })),
    hiddenTasks: Math.max(0, raw.tasks.length - MAX_TASKS),
  };
}

/** The turn's own tool calls (`turn` record) and the request-router's `main` record of the SAME running turn are one piece of work: one card.
 * Only while the turn runs (an active `main` record); the router's planned steps come first, then the calls. Everything else stays as it is. */
export function joinTurn(turn, records) {
  if (!turn) return records;
  const main = turn.state === 'active' ? records.find(record => record.source === 'main' && record.state === 'active') : undefined;
  if (!main) return [turn, ...records];
  // The router's placeholder step ("Main: active run (not overall task completion)") says nothing the card does not: it is not a step.
  const planned = main.tasks.filter(task => !/^Main: active run\b/.test(task.label) && !turn.tasks.some(call => call.id === task.id));
  return [{ ...turn, ...(main.goal ? { goal: main.goal } : {}), tasks: [...planned, ...turn.tasks].slice(-60), hiddenTasks: turn.hiddenTasks + main.hiddenTasks },
    ...records.filter(record => record !== main)];
}

/** Records of `sessionId`: running ones first, then the most recently updated; at most MAX_RECORDS. */
export async function readWork(sessionId, { directory = progressDirectory(), ...options } = {}) {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(sessionId ?? '')) return { records: [], total: 0 };
  let names;
  // A directory that does not exist yet means: no work was recorded. Any OTHER failure (busy disk, permissions) is "unreadable" and
  // throws, so the panel says it lost contact instead of silently closing as if there were no work.
  try { if ((await lstat(directory)).isSymbolicLink()) return { records: [], total: 0 }; names = await readdir(directory); } catch (error) { if (error?.code === 'ENOENT') return { records: [], total: 0 }; throw error; }
  const files = [];
  for (const name of names) {
    if (!name.endsWith('.json') || !/^[A-Za-z0-9-]{1,80}$/.test(name.slice(0, -5))) continue;
    try { const info = await lstat(path.join(directory, name)); if (info.isFile() && info.size <= FILE_LIMIT) files.push({ name, mtime: info.mtimeMs }); } catch { /* vanished */ }
  }
  // Newest files first; only the newest SCAN_LIMIT are opened (hundreds of old records exist).
  files.sort((a, b) => b.mtime - a.mtime);
  const found = [];
  for (const { name } of files.slice(0, SCAN_LIMIT)) {
    try {
      const raw = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
      if (raw?.id !== name.slice(0, -5) || raw.ownerSession !== sessionId || !Array.isArray(raw.tasks) || typeof raw.updatedAt !== 'string') continue;
      found.push(projectRecord(raw, options));
    } catch { /* a half written or foreign file is not a record */ }
  }
  found.sort((a, b) => (b.state === 'active') - (a.state === 'active') || b.updatedAt - a.updatedAt);
  return { records: found.slice(0, MAX_RECORDS), total: found.length };
}
