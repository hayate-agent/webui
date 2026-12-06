import { readdir, stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { homedir } from 'node:os';

// Invalidate on native settings/catalog/credential changes, without reading any
// credential contents or running extension initialization on every UI poll.
// This generated public model catalog rewrites fetchedAt on native startup;
// only effective catalog changes matter, not its refresh timestamp.
export async function previewVersion(cwd) {
  const agent = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent');
  const directories = [agent, path.join(cwd, '.pi')];
  const files = [];
  for (const directory of directories) {
    const names = await readdir(directory).catch(() => []);
    for (const name of names.filter(name => /\.json$/.test(name) || name === 'extensions')) files.push(path.join(directory, name));
  }
  return JSON.stringify(await Promise.all(files.sort().map(async file => {
    const info = await stat(file).catch(() => undefined);
    if (path.basename(file) === 'homelab-ai-gateway-models.json' && info?.isFile() && info.size <= 1024 * 1024) {
      try {
        const catalog = JSON.parse(await readFile(file, 'utf8'));
        if (typeof catalog.baseUrl === 'string' && Array.isArray(catalog.models)) return [file, createHash('sha256').update(JSON.stringify([catalog.baseUrl, catalog.models])).digest('hex')];
      } catch { /* Invalid catalogs retain metadata-based invalidation. */ }
    }
    return [file, info?.mtimeMs, info?.ctimeMs, info?.size];
  })));
}

/** A bounded success cache and one shared ephemeral preview slot, independent
 * of persistent chat capacity. Failed/unknown shutdowns never admit a duplicate.
 */
export function createModelPreviews({ makeRpc, children, load, version = previewVersion, maxEntries = 32, maxAgeMs = 300000, now = Date.now }) {
  const cache = new Map();
  let active;
  const preview = async (cwd, executable) => {
    const stamp = await version(cwd);
    const key = JSON.stringify([cwd, executable]);
    const existing = cache.get(key);
    // Native startup can itself update metadata. Polls must still observe this
    // admitted job; changed inputs invalidate only after that job has settled.
    if (existing && (existing.job.status === 'starting' || existing.stamp === stamp && now() - existing.at < maxAgeMs)) return existing.job;
    if (active) return { status: 'failed', code: 'preview-busy' };
    let worker;
    const job = { status: 'starting' };
    active = job;
    cache.set(key, { stamp, job, at: now() });
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    job.done = (async () => {
      let exited = false;
      try {
        worker = makeRpc({ cwd, executable, noSession: true });
        children.add(worker);
        worker.once('exit', () => { exited = true; children.delete(worker); if (active === job) active = undefined; });
        const result = await load(worker);
        await worker.close();
        // close is a verified native-exit receipt for real persistent workers.
        if (worker.nativeExited === true) { exited = true; children.delete(worker); }
        Object.assign(job, { status: 'ready', result });
      } catch {
        if (worker && !exited) {
          try { await worker.close(); } catch { /* retain the slot until actual exit */ }
          if (worker.nativeExited === true) { exited = true; children.delete(worker); }
        }
        Object.assign(job, { status: 'failed', code: 'preview-failed' });
      } finally {
        if ((!worker || exited) && active === job) active = undefined;
      }
    })();
    return job;
  };
  preview.forgetFailure = job => {
    for (const [key, entry] of cache) if (entry.job === job && job.status === 'failed') cache.delete(key);
  };
  return preview;
}
