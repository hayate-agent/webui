import net from 'node:net';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);
const inUse = () => Object.assign(Error('EADDRINUSE: PI owner socket is already in use'), { code: 'EADDRINUSE' });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

// Unlike a timestamp, this identity does not depend on the wall clock or PID reuse.
const validBootId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
let bootId;
export function currentBootId() {
  return bootId ??= (async () => {
    try {
      const value = (process.platform === 'linux'
        ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
        : process.platform === 'darwin'
          ? (await exec('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { timeout: 1000 })).stdout
          : '').trim();
      if (validBootId(value)) return value.toLowerCase();
    } catch { /* Without positive proof, leave the reservation in place. */ }
  })();
}
export function fromEarlierBoot(id, current) {
  return validBootId(id) && validBootId(current) && id.toLowerCase() !== current.toLowerCase();
}

// Kernel-held locks serialize new implementations, and disappear on process death.
// `keepAlive: false` holds the lock without keeping the event loop alive (a process
// that merely owns it for its lifetime must still exit normally).
export async function acquireOwnerLock(directory, { keepAlive = true } = {}) {
  if (process.platform === 'darwin') {
    let handle;
    try {
      handle = await open(path.join(directory, 'owners.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | 0x20, 0o600);
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid()) throw Error('Invalid PI owner lock file');
      return () => handle.close();
    } catch (error) {
      if (handle) await handle.close();
      if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') throw inUse();
      throw error;
    }
  }
  if (process.platform === 'linux') {
    const name = '\0pi-webui-owner-' + createHash('sha256').update(`${process.getuid()}:${await realpath(directory)}`).digest('hex');
    const lock = net.createServer();
    await new Promise((resolve, reject) => { lock.once('error', reject); lock.listen(name, resolve); });
    if (!keepAlive) lock.unref();
    return () => new Promise((resolve, reject) => lock.close(error => error ? reject(error) : resolve()));
  }
  return async () => {};
}

function probe(socketPath) {
  return new Promise((resolve, reject) => {
    const peer = net.createConnection(socketPath);
    const timer = setTimeout(() => { peer.destroy(); reject(Object.assign(Error('PI owner probe timed out'), { code: 'ETIMEDOUT' })); }, 1000);
    peer.once('connect', () => { clearTimeout(timer); peer.destroy(); reject(inUse()); });
    peer.once('error', error => { clearTimeout(timer); peer.destroy(); error.code === 'ECONNREFUSED' ? resolve() : reject(error); });
  });
}

export async function recoverOwnerSocket(socketPath, { inspect = lstat, connect = probe, runNetstat = () => exec('/usr/sbin/netstat', ['-anf', 'unix'], { maxBuffer: 16 * 1024 * 1024 }), ownedSocketPath } = {}) {
  if (!['darwin', 'linux'].includes(process.platform)) return;
  let original;
  try { original = await inspect(socketPath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!original.isSocket() || original.uid !== process.getuid()) throw Error('PI owner path is not a same-user socket');
  for (let i = 0; i < 3; i++) {
    await connect(socketPath);
    if (i < 2) await new Promise(resolve => setTimeout(resolve, 100));
  }
  // Only callers holding the owner lock may supply an ownership link. Its inode
  // cannot be recycled while the link exists, and a live owner holds that lock.
  let owned = false;
  if (ownedSocketPath) {
    const marker = await inspect(ownedSocketPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    owned = !!marker && marker.isSocket() && marker.uid === process.getuid() && same(original, marker);
  }
  if (process.platform === 'darwin' && !owned) {
    // A blocked legacy listener can refuse connections. Consult the kernel list;
    // netstat failure is deliberately fatal rather than risking a live socket.
    const { stdout } = await runNetstat();
    // Do not interpret an empty, truncated, or incompatible command response as
    // proof that the kernel has no named sockets.
    const lines = stdout.split('\n');
    if (!/^Active LOCAL \(UNIX\) domain sockets\s*$/.test(lines[0] ?? '') || !/^Address\s+Type\s+Recv-Q\s+Send-Q\s+Inode\s+Conn\s+Refs\s+Nextref\s+Addr\s*$/.test(lines[1] ?? '')) {
      throw Error('Cannot verify PI owner socket: unexpected netstat output');
    }
    for (const line of lines.slice(2)) {
      if (!line.trim()) continue;
      const match = line.match(/^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+(?:\s+(.+))?\s*$/);
      if (!match) throw Error('Cannot verify PI owner socket: unexpected netstat row');
      if (!match[1]) continue;
      // The bound pathname can be renamed and then reused for an unrelated
      // object; neither a matching nor a different inode proves liveness of
      // the target. Until identity can be established, fail closed.
      try { await inspect(match[1]); }
      catch (error) {
        // Kernel rows are a point-in-time snapshot. A disappearing pathname is
        // still no proof that our socket is stale: retain it and report busy.
        if (error.code !== 'ENOENT') throw error;
      }
      throw inUse();
    }
  }
  // directory is private (0700) and the caller holds the kernel owner lock.
  // New daemons cannot mutate this path; the legacy implementation only binds
  // owners.sock (EADDRINUSE while present), never replaces an existing pathname.
  // Recheck catches external/operator changes across asynchronous probes. This is
  // not protection from a same-uid actor deliberately renaming paths between
  // syscalls (which also has authority to kill the owner or remove its directory).
  const current = await inspect(socketPath);
  if (!current.isSocket() || !same(original, current) || current.uid !== process.getuid()) throw Error('PI owner socket changed during recovery');
  await unlink(socketPath);
  console.warn(`Removed stale PI owner socket: ${socketPath}`);
}
