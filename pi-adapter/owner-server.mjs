import net from 'node:net';
import { displayEvent, lineReader } from './wire-events.mjs';
import { mkdir, lstat, chmod, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { acquireOwnerLock, recoverOwnerSocket } from './owner-socket-recovery.mjs';

/** Dedicated daemon boundary. Only the owning PI process executes commands.
 * Unix socket access grants agent control: require a private same-user directory.
 * No session file is opened for writing by this service. */
export async function createOwnerServer(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077) throw Error('PI bridge directory must be private and owned by current user');
  const socketPath = path.join(directory, 'owners.sock');
  const owners = new Map(), peers = new Set(), events = new EventEmitter();
  const server = net.createServer(peer => {
    peers.add(peer); peer.setEncoding('utf8');
    let owner, reason = 'peer-closed';
    const disconnect = why => { reason = why; peer.destroy(); };
    const timeout = setTimeout(() => disconnect('registration-timeout'), 5000);
    peer.on('error', () => {});
    peer.on('data', lineReader({ maxBytes: 32 * 1024 * 1024,
      onDiscard: () => events.emit('diagnostic', { at: new Date().toISOString(), session: owner?.id, reason: 'oversized-frame-discarded' }),
      onInvalid: () => disconnect('invalid-frame'),
      onRecord: record => {
        if (!owner) {
          if (record.type !== 'register' || typeof record.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(record.sessionId) || typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd) || owners.has(record.sessionId)) return disconnect('invalid-or-duplicate-registration');
          clearTimeout(timeout);
          owner = { id: record.sessionId, cwd: record.cwd, name: typeof record.name === 'string' ? record.name.slice(0, 300) : 'PI session', features: Array.isArray(record.features) ? ['reload-v1', 'history-page-v1', 'image-prompt-v1', 'history-images-v1', 'history-outline-v1', 'session-model-v1', 'bounded-events-v1', 'idle-prompt-v1', 'prompt-outcome-v1', 'voice-turn-v1'].filter(feature => record.features.includes(feature)) : [], pending: new Map(), peer };
          owners.set(owner.id, owner);
          peer.write(JSON.stringify({ type: 'registered' }) + '\n'); events.emit('change');
        } else if (record.type === 'response' && typeof record.id === 'string') {
          const request = owner.pending.get(record.id);
          if (!request) return;
          clearTimeout(request.timer); owner.pending.delete(record.id);
          if (record.success === true) request.resolve(record.data);
          else if (request.command === 'prompt' && (record.success !== false || record.reason === 'unknown' || !owner.features.includes('prompt-outcome-v1'))) request.reject(Error('PI prompt outcome unknown; do not automatically retry'));
          else request.reject(Object.assign(Error('PI owner rejected command'), ['busy', 'slash-command', 'invalid-mode'].includes(record.reason) ? { reason: record.reason } : {}));
        } else if (record.type === 'event' && record.event && typeof record.event.type === 'string') {
          events.emit('event', { sessionId: owner.id, event: displayEvent(record.event) });
        } else return disconnect('invalid-record');
      }
    }));
    peer.on('close', () => {
      clearTimeout(timeout); peers.delete(peer);
      events.emit('diagnostic', { at: new Date().toISOString(), session: owner?.id, reason });
      if (!owner) return;
      if (owners.get(owner.id) === owner) owners.delete(owner.id);
      for (const request of owner.pending.values()) { clearTimeout(request.timer); request.reject(Error('PI disconnected; command outcome may be unknown')); }
      owner.pending.clear(); events.emit('change');
    });
  });
  const releaseLock = await acquireOwnerLock(directory);
  // libuv unlinks the pathname passed to listen on close, regardless of what
  // now occupies it. Bind a short private name and publish a hard link instead.
  const bindPath = path.join(directory, `.${randomUUID().slice(0, 7)}`);
  const ownedSocketPath = path.join(directory, 'owners.sock.identity');
  let listening = false, published = false, marked = false, bound, closing;
  const removeOwned = async pathname => {
    const now = await lstat(pathname).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (now && now.dev === bound.dev && now.ino === bound.ino && now.isSocket()) await unlink(pathname);
  };
  try {
    await recoverOwnerSocket(socketPath, { ownedSocketPath });
    // Any remaining marker predates this locked startup; reject unexpected files.
    const oldMarker = await lstat(ownedSocketPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (oldMarker) {
      if (!oldMarker.isSocket() || oldMarker.uid !== process.getuid()) throw Error('Invalid PI owner socket identity');
      await unlink(ownedSocketPath);
    }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(bindPath, resolve); });
    listening = true;
    await chmod(bindPath, 0o600);
    bound = await lstat(bindPath);
    await link(bindPath, ownedSocketPath);
    marked = true;
    await link(bindPath, socketPath);
    published = true;
    await unlink(bindPath);
  } catch (error) {
    if (listening) await new Promise(resolve => server.close(resolve));
    try {
      if (published) await removeOwned(socketPath);
      if (marked) await removeOwned(ownedSocketPath);
    } finally { await releaseLock(); }
    throw error;
  }
  return {
    events, socketPath,
    list: () => [...owners.values()].map(({ id, cwd, name, features }) => ({ id, cwd, name, features, owner: 'tui', connected: true })),
    command(sessionId, command, data = {}, timeoutMs = 30000) {
      const owner = owners.get(sessionId);
      if (!owner) return Promise.reject(Error('Session has no connected owner'));
      if (!['snapshot', 'snapshot-page', 'history-outline', 'history-around', 'prompt', 'voice-turn', 'abort', 'rename', 'reload', 'models', 'choose-model'].includes(command)) return Promise.reject(Error('Unsupported owner command'));
      // Read-only snapshots are identical for concurrent consumers. Coalesce
      // them rather than making a legacy connector queue multiple huge branches
      // (its socket backpressure guard can disconnect the native owner).
      if (command === 'snapshot' && owner.snapshotPending) return owner.snapshotPending;
      if (owner.pending.size >= 32 || owner.peer.writableLength > 1024 * 1024) return Promise.reject(Error('PI owner busy'));
      const id = randomUUID();
      const result = new Promise((resolve, reject) => {
        // An idle prompt can legitimately remain queued longer than any command
        // deadline. Keep its response mapping until delivery or disconnection;
        // timing out here would leave a prompt that can still execute later.
        const timer = command === 'prompt' && data.mode === 'idle' ? undefined : setTimeout(() => { owner.pending.delete(id); reject(Error('PI command timed out; outcome unknown; do not automatically retry')); }, timeoutMs);
        owner.pending.set(id, { resolve, reject, timer, command });
        owner.peer.write(JSON.stringify({ type: 'command', id, command, data }) + '\n');
      });
      if (command === 'snapshot') {
        owner.snapshotPending = result;
        const clear = () => { if (owner.snapshotPending === result) owner.snapshotPending = undefined; };
        result.then(clear, clear);
      }
      return result;
    },
    close() {
      return closing ??= (async () => {
      const closed = new Promise(resolve => server.close(resolve));
      for (const peer of peers) peer.destroy();
      await closed;
      try {
        await removeOwned(socketPath);
        await removeOwned(ownedSocketPath);
      } finally { await releaseLock(); }
      })();
    },
  };
}
