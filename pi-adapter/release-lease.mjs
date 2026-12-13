import { mkdir, writeFile, rename, unlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A gateway started from a native software-updates release keeps importing and
// forking modules (the PI broker) from that release for its whole lifetime.
// Detached PI brokers (and the native PI they run) outlive the gateway and
// load `rpc-commands.mjs` from the release, so they hold their own lease.
// The lease tells the native update owner which release a live process still
// runs, so it is neither pruned underneath it nor left running stale code.
const RELEASE = /^(.*\/software-updates)\/releases\/([0-9a-f-]{36})\/webui(?:\/|$)/;

/** Returns { root, release } when `file` (after symlink resolution) lies inside a managed release. */
export async function managedRelease(file = fileURLToPath(import.meta.url)) {
 const match = RELEASE.exec(await realpath(file).catch(() => file));
 return match ? { root: match[1], release: match[2] } : undefined;
}

/** Publishes `software-updates/leases/<component>-<pid>.json`; returns a remover. No-op outside a managed release. */
export async function holdReleaseLease({ file, component = 'webui', pid = process.pid, now = Date.now } = {}) {
 const managed = await managedRelease(file);
 if (!managed) return async () => {};
 const directory = path.join(managed.root, 'leases'), lease = path.join(directory, `${component}-${pid}.json`);
 await mkdir(directory, { recursive: true, mode: 0o700 });
 const temporary = lease + '.tmp';
 await writeFile(temporary, JSON.stringify({ schema: 1, component, pid, release: managed.release, startedAt: now() }) + '\n', { mode: 0o600 });
 await rename(temporary, lease);
 return () => unlink(lease).catch(() => {});
}
