// Central Work Items of this WebUI backend: data directory, instance ID, storage backend, service and pruning.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStorage } from './storage.mjs';
import { createWorkItemsService } from './service.mjs';

export const defaultDataDirectory = (env = process.env) => env.HAYATE_WEBUI_DATA_DIR || path.join(homedir(), '.local', 'state', 'hayate-webui');

/** The stable ID of this WebUI instance: explicit, else created once in its data directory. */
export async function instanceId(directory, explicit) {
  if (explicit) return explicit;
  const file = path.join(directory, 'instance-id');
  try { const value = (await readFile(file, 'utf8')).trim(); if (/^[A-Za-z0-9_.:-]{8,200}$/.test(value)) return value; } catch { /* first start */ }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const value = randomUUID();
  try { await writeFile(file, value + '\n', { flag: 'wx', mode: 0o600 }); return value; }
  catch { return (await readFile(file, 'utf8')).trim(); } // a concurrent first start won
}

/** Opens the service; never throws: a broken store leaves Work Items unavailable (503), the dashboard keeps running. */
export async function startCentralWorkItems({ directory = defaultDataDirectory(), id, label, backend = 'sqlite', pruneMs = 3600000, retention, log = console.error } = {}) {
  let storage;
  try {
    storage = await openStorage(backend, { directory });
    const service = createWorkItemsService({ storage, instanceId: await instanceId(directory, id), label, ...(retention ? { retention } : {}) });
    service.storageBackend = storage.backend;
    const prune = () => { try { service.prune(); } catch { log('Work Items pruning failed; retrying later'); } };
    prune();
    const timer = setInterval(prune, pruneMs); timer.unref();
    return { service, stop() { clearInterval(timer); storage.close(); } };
  } catch (error) {
    try { storage?.close(); } catch { /* already closed */ }
    log(`Work Items unavailable: ${error.message}`);
    return { service: undefined, stop() {} };
  }
}
