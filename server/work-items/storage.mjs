// Exchangeable storage for the central Work Items service. Every backend implements the same small interface;
// every row carries the WebUI scope (its connection ID), so one store can never mix the data of two WebUIs.
//
//   get(scope, kind, id) -> object | undefined        list(scope, kind) -> object[]
//   put(scope, kind, id, data)                         remove(scope, kind, id)
//   append(scope, event, at) -> seq                     events(scope, after, limit) -> [{ seq, ...event }]
//   ack(scope, seq)                                    pending(scope, limit) -> undelivered events
//   transaction(fn) -> fn()'s result, atomically       prune({ now, completedTaskMs, eventMs }) -> { tasks, events, grants }
//   (prune removes completed tasks and events older than their retention, and every expired grant or enrollment)
//   close()
//
// Kinds: project, task, acl, agent, grant, enrollment. Data is plain JSON; grants and enrollments carry expiresAt.
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';

const backends = new Map();
/** Register another backend (a plugin/connector, e.g. a shared database). `factory(options)` returns the interface above. */
export function registerStorageBackend(name, factory) {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || typeof factory !== 'function') throw Error('Invalid Work Items storage backend');
  backends.set(name, factory);
}
export async function openStorage(name, options) {
  const factory = backends.get(name);
  if (!factory) throw Error(`Unknown Work Items storage backend ${name}`);
  return factory(options);
}

const copy = value => value === undefined ? undefined : structuredClone(value);
const expired = (kind, data, now, completedTaskMs) =>
  kind === 'task' ? data.completed === true && Date.parse(data.completedAt ?? data.updatedAt ?? 0) < now - completedTaskMs
    : kind === 'grant' || kind === 'enrollment' ? data.expiresAt <= now : false;

export function memoryStorage() {
  const rows = new Map(); const log = []; let seq = 0;
  const key = (scope, kind, id) => JSON.stringify([scope, kind, id]);
  return {
    backend: 'memory',
    get: (scope, kind, id) => copy(rows.get(key(scope, kind, id))?.data),
    list: (scope, kind) => [...rows.values()].filter(row => row.scope === scope && row.kind === kind).map(row => copy(row.data)),
    put(scope, kind, id, data) { rows.set(key(scope, kind, id), { scope, kind, id, data: copy(data) }); },
    remove(scope, kind, id) { rows.delete(key(scope, kind, id)); },
    append(scope, event, at = Date.now()) { log.push({ scope, seq: ++seq, createdAt: at, deliveredAt: null, data: copy(event) }); return seq; },
    events: (scope, after, limit) => log.filter(e => e.scope === scope && e.seq > after).slice(0, limit).map(e => ({ seq: e.seq, ...copy(e.data) })),
    pending: (scope, limit) => log.filter(e => e.scope === scope && !e.deliveredAt).slice(0, limit).map(e => ({ seq: e.seq, ...copy(e.data) })),
    ack(scope, seq) { const e = log.find(item => item.scope === scope && item.seq === seq); if (e) e.deliveredAt = Date.now(); },
    transaction(fn) {
      const saved = new Map([...rows].map(([k, v]) => [k, copy(v)])); const length = log.length, last = seq;
      try { return fn(); } catch (error) { rows.clear(); for (const [k, v] of saved) rows.set(k, v); log.length = length; seq = last; throw error; }
    },
    prune({ now = Date.now(), completedTaskMs, eventMs }) {
      const out = { tasks: 0, events: 0, grants: 0 };
      for (const [k, row] of rows) if (expired(row.kind, row.data, now, completedTaskMs)) { rows.delete(k); out[row.kind === 'task' ? 'tasks' : 'grants']++; }
      for (let i = log.length - 1; i >= 0; i--) if (log[i].createdAt < now - eventMs) {
        const {scope,data,deliveredAt} = log[i];
        if (!deliveredAt && data.assignment && rows.get(key(scope,'task',data.taskId))?.data.board?.assignment === data.assignment) continue;
        log.splice(i, 1); out.events++;
      }
      return out;
    },
    close() {},
  };
}

export async function sqliteStorage({ directory, file = 'work-items.sqlite' }) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const location = path.join(directory, file);
  const db = new DatabaseSync(location);
  try { chmodSync(location, 0o600); } catch { /* best effort */ }
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS records (scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, kind, id));
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER);
    CREATE INDEX IF NOT EXISTS events_scope ON events (scope, seq);`);
  const q = Object.fromEntries(Object.entries({
    get: 'SELECT data FROM records WHERE scope = ? AND kind = ? AND id = ?',
    list: 'SELECT data FROM records WHERE scope = ? AND kind = ? ORDER BY rowid',
    put: 'INSERT INTO records (scope, kind, id, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (scope, kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
    remove: 'DELETE FROM records WHERE scope = ? AND kind = ? AND id = ?',
    append: 'INSERT INTO events (scope, data, created_at) VALUES (?, ?, ?)',
    events: 'SELECT seq, data FROM events WHERE scope = ? AND seq > ? ORDER BY seq LIMIT ?',
    pending: 'SELECT seq, data FROM events WHERE scope = ? AND delivered_at IS NULL ORDER BY seq LIMIT ?',
    ack: 'UPDATE events SET delivered_at = ? WHERE scope = ? AND seq = ?',
    pruneTasks: `DELETE FROM records WHERE kind = 'task' AND json_extract(data, '$.completed') = 1 AND COALESCE(json_extract(data, '$.completedAt'), json_extract(data, '$.updatedAt'), '') < ?`,
    pruneGrants: `DELETE FROM records WHERE kind IN ('grant', 'enrollment') AND json_extract(data, '$.expiresAt') <= ?`,
    pruneEvents: `DELETE FROM events WHERE created_at < ? AND (delivered_at IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM records r WHERE r.scope=events.scope AND r.kind='task' AND r.id=json_extract(events.data,'$.taskId')
        AND json_extract(r.data,'$.board.assignment')=json_extract(events.data,'$.assignment')))`,
  }).map(([name, sql]) => [name, db.prepare(sql)]));
  let depth = 0;
  const event = row => ({ seq: Number(row.seq), ...JSON.parse(row.data) });
  return {
    backend: 'sqlite', file: location,
    get: (scope, kind, id) => { const row = q.get.get(scope, kind, id); return row ? JSON.parse(row.data) : undefined; },
    list: (scope, kind) => q.list.all(scope, kind).map(row => JSON.parse(row.data)),
    put(scope, kind, id, data) { q.put.run(scope, kind, id, JSON.stringify(data), Date.now()); },
    remove(scope, kind, id) { q.remove.run(scope, kind, id); },
    append: (scope, data, at = Date.now()) => Number(q.append.run(scope, JSON.stringify(data), at).lastInsertRowid),
    events: (scope, after, limit) => q.events.all(scope, after, limit).map(event),
    pending: (scope, limit) => q.pending.all(scope, limit).map(event),
    ack(scope, seq) { q.ack.run(Date.now(), scope, seq); },
    transaction(fn) {
      if (depth) return fn();
      db.exec('BEGIN IMMEDIATE'); depth++;
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      finally { depth--; }
    },
    prune({ now = Date.now(), completedTaskMs, eventMs }) {
      return {
        tasks: Number(q.pruneTasks.run(new Date(now - completedTaskMs).toISOString()).changes),
        events: Number(q.pruneEvents.run(now - eventMs).changes),
        grants: Number(q.pruneGrants.run(now).changes),
      };
    },
    close() { if (db.isOpen) db.close(); },
  };
}

registerStorageBackend('memory', () => memoryStorage());
registerStorageBackend('sqlite', options => sqliteStorage(options));
