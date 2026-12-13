import { mkdir, lstat, readFile, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const ID = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,128}$/;
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export async function privateDirectory(directory) {
 await mkdir(directory, { recursive: true, mode: 0o700 });
 const info = await lstat(directory);
 if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('Hermes connector directory must be private and user-owned');
}
export async function privateRead(file) {
 const info = await lstat(file);
 if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 2 * 1024 * 1024) throw Error('Unsafe Hermes connector state');
 return JSON.parse(await readFile(file, 'utf8'));
}
export async function atomicWrite(file, value) {
 const temporary = file + '.' + randomUUID() + '.tmp';
 let handle;
 try { handle = await open(temporary, 'wx', 0o600); await handle.writeFile(JSON.stringify(value)); await handle.sync(); await handle.close(); handle = undefined; await rename(temporary, file); }
 finally { await handle?.close(); await unlink(temporary).catch(() => {}); }
}
/** Presentation grants and operation identities, never a copy of native history. */
export async function connectorState(directory) {
 await privateDirectory(directory);
 const file = path.join(directory, 'bindings.json'); let data;
 try { data = await privateRead(file); } catch (error) { if (error.code !== 'ENOENT') throw error; data = { version: 1, profile: null, sessions: {} }; }
 if (data.version !== 1 || !data.sessions || Array.isArray(data.sessions) || typeof data.sessions !== 'object') throw Error('Invalid Hermes bindings');
 let queue = Promise.resolve();
 const change = fn => { const task = queue.then(async () => { const copy = structuredClone(data); const result = fn(copy); await atomicWrite(file, copy); data = copy; return result; }); queue = task.catch(() => {}); return task; };
 return {
  get sessions() { return structuredClone(data.sessions); },
  profile(id) { return change(next => { if (next.profile && next.profile !== id) throw Error('Hermes profile changed'); next.profile = id; }); },
  rememberCompletion(id, messageId, status) {
   if (!ID.test(id) || !/^\d{1,16}$/.test(messageId) || !['completed', 'failed', 'cancelled', 'incomplete'].includes(status)) throw Error('Invalid Hermes completion receipt');
   return change(next => {
    const binding = next.sessions[id]; if (!binding) return;
    binding.messageStatuses = Object.fromEntries([...Object.entries(binding.messageStatuses ?? {}).filter(([key]) => key !== messageId), [messageId, status]].slice(-256));
   });
  },
  select(id, status) {
   if (!ID.test(id) || !['active', 'closed', 'archived', 'deleted'].includes(status)) throw Error('Invalid session binding');
   return change(next => { if (!Object.hasOwn(next.sessions, id) && Object.keys(next.sessions).length >= 200) throw Error('Hermes session binding limit'); next.sessions[id] = { ...next.sessions[id], status }; });
  },
 };
}
/** Exclusive receipts prevent concurrent retries and uncertain non-idempotent controls from re-executing. */
export async function operationJournal(directory) {
 await privateDirectory(directory); const operations = path.join(directory, 'operations'); await privateDirectory(operations);
 const active = new Map();
 return {
  async lookup(key) {
   if (!UUID.test(key ?? '')) throw Error('Stable operation UUID required');
   try { return await privateRead(path.join(operations, key + '.json')); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  },
  async run(key, intent, perform, { retryPending = false } = {}) {
   if (!UUID.test(key)) throw Error('Stable operation UUID required');
   const fingerprint = JSON.stringify(intent), file = path.join(operations, key + '.json');
   if (active.has(key)) { const item = active.get(key); if (item.fingerprint !== fingerprint) throw Error('Operation identity conflict'); return item.promise; }
   const promise = (async () => {
    let prior;
    try { prior = await privateRead(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (prior) {
     if (prior.fingerprint !== fingerprint) throw Error('Operation identity conflict');
     if (prior.complete) return prior.result;
     if (!retryPending) throw Error('Operation outcome unknown; inspect native session before retry');
    } else await atomicWrite(file, { fingerprint, pending: true });
    const result = await perform();
    if (Buffer.byteLength(JSON.stringify(result)) > 64000) throw Error('Hermes receipt too large');
    await atomicWrite(file, { fingerprint, complete: true, result }); return result;
   })();
   active.set(key, { fingerprint, promise });
   try { return await promise; } finally { active.delete(key); }
  },
 };
}
