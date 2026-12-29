import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, unlink, chmod, lstat, rename, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { RpcOwner } from './rpc-owner.mjs';
import { displayEvent, lineReader } from './wire-events.mjs';
import { acquireOwnerLock, currentBootId } from './owner-socket-recovery.mjs';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { holdReleaseLease } from './release-lease.mjs';

// Admission manifests carrying this fence are marked `spawned` by the broker,
// durably and under its per-key lock, BEFORE native PI can exist. An exited or
// unlocked broker whose manifest was never marked provably owns no PI process.
export const SPAWN_FENCE = 'spawn-v1';
export const brokerLockDirectory = (directory, key) => path.join(directory, 'rpc-locks', 'broker-' + key);
let brokerLock; // held for the broker's lifetime; the kernel releases it on exit

// A detached, same-user owner, not a gateway child lifecycle. A gateway may
// disconnect at any time; only explicit release closes stdin of native PI.
export async function runBroker(directory, key, options) {
 const socketPath = path.join(directory, `.r${key}`), manifest = path.join(directory, 'rpc', key + '.json');
 // A startup/reconnect failure must not permit a second writer to a resumed
 // file, even before this broker has managed to publish its descriptor.
 await mkdir(brokerLockDirectory(directory, key), { recursive: true, mode: 0o700 });
 brokerLock = await acquireOwnerLock(brokerLockDirectory(directory, key), { keepAlive: false });
 let releaseFile;
 const lockFile = async filename => {
  // New PI files may not exist until the first prompt. Lock their canonical
  // parent/name now, not only after the history has been written.
  const file = path.join(await realpath(path.dirname(filename)), path.basename(filename));
  const lockDirectory = path.join(directory, 'rpc-locks', createHash('sha256').update(file).digest('hex').slice(0, 24));
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
  releaseFile = await acquireOwnerLock(lockDirectory);
 };
 if (options.resume) {
  try { await lockFile(options.resume); }
  catch (error) { await unlink(manifest).catch(() => {}); throw error; } // PI has not been spawned.
 }
 // The parent published durable admission before forking this broker.
 // Recovery may have retired an unspawned admission while this broker was
 // still loading: then the manifest is gone and nothing must be spawned.
 await privateFile(manifest);
 const admission = JSON.parse(await readFile(manifest, 'utf8'));
 if (admission.key !== key) throw Error('PI broker admission mismatch');
 // Held until native exit; Core treats a dead PID's lease as stale.
 const releaseLease = await holdReleaseLease({ component: 'pi-broker' }).catch(() => async () => {});
 if (admission.fence === SPAWN_FENCE) {
  const marking = manifest + '.tmp';
  await writeFile(marking, JSON.stringify({ ...admission, spawned: true }), { mode: 0o600 });
  await rename(marking, manifest);
 }
 const bootId = await currentBootId();
 const owner = new RpcOwner(options), peers = new Set();
 const send = (peer, value) => { if (!peer.destroyed) peer.write(JSON.stringify(value) + '\n'); };
 const server = net.createServer(peer => {
  peers.add(peer); peer.setEncoding('utf8'); peer.on('error', () => {}); peer.on('close', () => peers.delete(peer));
  peer.on('drain', () => {
   if (!peer.needsState) return; peer.needsState = false;
   send(peer, { type: 'state', busy: owner.busy, dialogs: [...owner.dialogs.values()].slice(-32).map(displayEvent) });
  });
  peer.on('data', lineReader({ maxBytes: 8 * 1024 * 1024, onInvalid: () => peer.destroy(), onRecord: frame => { void (async () => {
   if (typeof frame.id !== 'string') return peer.destroy();
   try {
    let data;
    if (frame.type === 'hello') { const state = await owner.command('get_state'); data = { state, dialogs: [...owner.dialogs.values()], busy: owner.busy, pid: owner.child.pid }; }
    else if (frame.type === 'close') {
     if (frame.data?.abort === true) { await owner.close({ abort: true }); return; } // the operator closed the chat: whatever runs is aborted
     // Release / idle eviction: only an idle PI is ended; a prompt admitted since the caller's check is not cut off.
     const state = await owner.command('get_state');
     if (owner.busy || state.isStreaming || state.isCompacting || state.pendingMessageCount) throw Error('PI busy: release refused');
     await owner.close(); return;
    }
    else if (frame.type === 'compact') data = await owner.startCompaction(frame.data);
    else if (frame.type === 'reload') data = await owner.command('reload');
    else if (frame.type === 'dialog') data = owner.respondToDialog(frame.dialog, frame.answer);
    else if (['get_state', 'get_entries', 'get_commands', 'get_available_models', 'set_model', 'set_thinking_level', 'set_session_name', 'fork', 'prompt', 'voice-turn', 'abort'].includes(frame.type)) data = await owner.command(frame.type, frame.data);
    else throw Error('Unsupported broker command');
    if (frame.type === 'fork') {
     await owner.ready();
     const releasePrevious = releaseFile; releaseFile = undefined;
     try { await lockFile(owner.sessionFile); }
     catch (error) { releaseFile = releasePrevious; throw error; }
     await releasePrevious?.();
     const temporary = manifest + '.tmp';
     await writeFile(temporary, JSON.stringify({ version: 1, bootId, key, id: owner.id, cwd: owner.cwd }), { mode: 0o600 });
     await rename(temporary, manifest);
    }
    const response = { type: 'response', id: frame.id, success: true, data };
    const bytes = JSON.stringify(response);
    // History responses are authoritative and have the native RPC allowance,
    // not the much smaller budget for disposable display notifications.
    if (Buffer.byteLength(bytes) > 16 * 1024 * 1024) throw Error('RPC response exceeds native frame budget');
    send(peer, response);
   } catch (error) {
    const busy = /^PI busy:/.test(error?.message), unavailable = error?.message === 'PI RPC unavailable';
    send(peer, { type: 'response', id: frame.id, success: false, ...(busy || unavailable || error?.notDelivered ? { notDelivered: true, reason: error.reason ?? (busy ? 'busy' : 'unavailable') } : {}) });
   }
  })().catch(() => peer.destroy()); } }));
 });
 owner.on('event', event => {
  for (const peer of peers) {
   // Bound only disposable presentation events; keep PI and its reservations alive.
   if (peer.writableLength < 512 * 1024) send(peer, { type: 'event', event, busy: owner.busy });
   else peer.needsState = true; // drain repairs dropped lifecycle/dialog state.
  }
 });
 owner.on('diagnostic', value => console.error(JSON.stringify({ component: 'pi-rpc-broker', ...value })));
 let closing = false;
 const cleanup = async (nativeExit = false) => {
  if (closing) return; closing = true;
  await Promise.all([...peers].map(peer => new Promise(resolve => {
   if (!nativeExit || peer.destroyed) { peer.destroy(); resolve(); return; }
   const timer = setTimeout(() => { peer.destroy(); resolve(); }, 1000); timer.unref();
   peer.once('close', () => { clearTimeout(timer); resolve(); });
   peer.end(JSON.stringify({ type: 'native-exit' }) + '\n', () => { clearTimeout(timer); peer.destroy(); resolve(); });
  })));
  await new Promise(resolve => server.close(resolve));
  await unlink(socketPath).catch(() => {}); await unlink(manifest).catch(() => {});
  await releaseFile?.(); await releaseLease();
 };
 owner.once('exit', () => { void cleanup(true); });
 try {
  await owner.ready();
  if (options.nativeId && owner.id !== options.nativeId) throw Error('PI resumed identity mismatch; requested identity remains reserved');
  if (!releaseFile && owner.sessionFile) await lockFile(owner.sessionFile);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  await chmod(socketPath, 0o600);
  await mkdir(path.dirname(manifest), { recursive: true, mode: 0o700 });
  const manifestDirectory = await lstat(path.dirname(manifest));
  if (!manifestDirectory.isDirectory() || manifestDirectory.isSymbolicLink() || manifestDirectory.uid !== process.getuid() || manifestDirectory.mode & 0o077) throw Error('Unsafe broker registry');
  const readyFile = manifest + '.tmp';
  await writeFile(readyFile, JSON.stringify({ version: 1, bootId, key, id: owner.id, cwd: owner.cwd, ...(options.nativeId ? { requestedId: options.nativeId } : {}), ...(options.creationKey ? { creationKey: options.creationKey } : {}) }), { mode: 0o600 });
  await rename(readyFile, manifest);
  // Readiness notification is optional; the descriptor/socket are the durable
  // authority. A vanished gateway must not send a healthy PI into shutdown.
  if (process.connected) process.send?.({ ready: true }, () => { if (process.connected) process.disconnect?.(); });
 } catch {
  // A startup failure cannot revoke ownership while native PI may persist.
  // The exit listener remains responsible for releasing the reservation.
  try { await owner.close(); }
  catch { process.disconnect?.(); throw Error('PI broker startup failed; native owner and lock retained until exit'); }
  await cleanup(); throw Error('PI broker startup failed');
 }
 return { owner, cleanup };
}

export async function privateFile(file, socket = false) {
 const info = await lstat(file);
 if (info.uid !== process.getuid() || info.mode & 0o077 || info.isSymbolicLink() || !(socket ? info.isSocket() : info.isFile())) throw Error('Unsafe PI broker endpoint');
}
const isMain = () => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
 runBroker(process.argv[2], process.argv[3], JSON.parse(process.argv[4])).catch(error => { console.error(error.message); process.exitCode = 1; process.disconnect?.(); });
}
