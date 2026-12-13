import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readdir, readFile, lstat, writeFile, rename, unlink } from 'node:fs/promises';
import { privateFile, SPAWN_FENCE, brokerLockDirectory } from './rpc-broker.mjs';
import { lineReader, isAnswerableDialog } from './wire-events.mjs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { currentBootId, fromEarlierBoot, acquireOwnerLock } from './owner-socket-recovery.mjs';

const HANDSHAKE_MS = 2000;

/** A fenced admission whose broker never marked it `spawned` cannot have started
 * native PI. Under the broker's own lock (free only when no broker for this key
 * runs) it is removed, so the same creation identity may start afresh. Any doubt
 * (lock held, marked, legacy unfenced manifest, I/O error) keeps the reservation. */
export async function retireUnspawned(directory, key) {
 // Only kernel-held broker locks (darwin/linux) prove that no broker is running.
 if (!['darwin', 'linux'].includes(process.platform)) return false;
 const manifest = path.join(directory, 'rpc', key + '.json');
 let release;
 try {
  await mkdir(brokerLockDirectory(directory, key), { recursive: true, mode: 0o700 });
  release = await acquireOwnerLock(brokerLockDirectory(directory, key));
  const descriptor = JSON.parse(await readFile(manifest, 'utf8'));
  if (descriptor.key !== key || descriptor.fence !== SPAWN_FENCE || descriptor.spawned === true) return false;
  await unlink(manifest);
  return true;
 } catch (error) { return error?.code === 'ENOENT' && !!release; }
 finally { await release?.(); }
}

export class PersistentRpc extends EventEmitter {
 pending = new Map(); dialogs = new Map(); persistent = true; closed = true;
 constructor({ directory, descriptor, ...options }) {
  super(); this.directory = directory; this.options = options; this.cwd = descriptor?.cwd ?? options.cwd;
  this.key = descriptor?.key ?? randomUUID().replaceAll('-', '').slice(0, 16); this.id = descriptor?.id;
  this.creationKey = descriptor?.creationKey ?? options.creationKey; this.starting = descriptor?.starting === true;
  if (!descriptor) { this.id = options.nativeId ?? `starting_${this.key}`; this.starting = true; }
  this.attached = this.open(descriptor).catch(async error => {
   this.closed = true;
   if (!descriptor && !this.mayOwnNative) await unlink(path.join(this.directory, 'rpc', this.key + '.json')).catch(() => {});
   throw error;
  });
 }
 async open(descriptor) {
  const info = await lstat(this.directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077) throw Error('Unsafe broker directory');
  if (!descriptor) {
   // Publish admission atomically BEFORE spawning anything. The gateway owner
   // lock serializes this with restart/recovery; a crash leaves a conservative
   // reservation even if the child has not started yet.
   const registry = path.join(this.directory, 'rpc'); await mkdir(registry, { recursive: true, mode: 0o700 });
   const registryInfo = await lstat(registry);
   if (!registryInfo.isDirectory() || registryInfo.isSymbolicLink() || registryInfo.uid !== process.getuid() || registryInfo.mode & 0o077) throw Error('Unsafe broker registry');
   const bootId = await currentBootId();
   const admission = { version: 1, bootId, key: this.key, id: this.id, cwd: this.cwd, starting: true, fence: SPAWN_FENCE, ...(this.options.resume ? { resume: this.options.resume } : {}), ...(this.creationKey ? { creationKey: this.creationKey } : {}) };
   const manifest = path.join(registry, this.key + '.json'), temporary = manifest + '.tmp';
   await writeFile(temporary, JSON.stringify(admission), { flag: 'wx', mode: 0o600 }); await rename(temporary, manifest);
   const diagnostic = await open(path.join(this.directory, 'rpc-diagnostics.log'), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
   const info = await diagnostic.stat();
   if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) { await diagnostic.close(); throw Error('Unsafe broker diagnostics file'); }
   this.mayOwnNative = true;
   const child = fork(fileURLToPath(new URL('./rpc-broker.mjs', import.meta.url)), [this.directory, this.key, JSON.stringify(this.options)], { detached: true, execArgv: [], stdio: ['ignore', 'ignore', diagnostic.fd, 'ipc'] });
   await diagnostic.close();
   await new Promise((resolve, reject) => {
    // HTTP callers may time out, but that is not authority to abandon a
    // detached startup. Keep its promise/idempotency reservation until the
    // broker reports readiness or actually exits; no timer admits a duplicate.
    const finish = error => { child.off('message', message); child.off('exit', exited); child.off('error', finish); if (child.connected) child.disconnect(); child.unref(); error ? reject(error) : resolve(); };
    const message = value => { if (value?.ready) finish(); };
    let settled = false;
    const exited = async () => {
     if (settled) return; settled = true;
     // Manifest deletion is performed only before native spawn or after its
     // verified exit. A retained manifest means a crash, not an exit proof,
     // unless the broker provably never reached its spawn fence (for example
     // its module could not even be loaded): then no native PI can exist.
     try {
      const retained = await lstat(manifest).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!retained || await retireUnspawned(this.directory, this.key)) { this.mayOwnNative = false; this.nativeExited = true; }
     } catch { /* keep the conservative reservation */ }
     finish(Error('PI broker exited before ready'));
    };
    child.on('message', message); child.once('error', exited); child.once('exit', exited);
   });
  }
  const endpoint = path.join(this.directory, `.r${this.key}`); await privateFile(endpoint, true);
  if (this.detached || this.nativeExited) throw Error('PI broker unavailable');
  const peer = net.createConnection(endpoint); this.peer = peer; peer.setEncoding('utf8');
  peer.on('error', () => {});
  peer.on('data', lineReader({ maxBytes: 16 * 1024 * 1024, onInvalid: () => peer.destroy(), onRecord: record => {
   if (record.type === 'native-exit') { this.nativeExited = true; }
   else if (record.type === 'state') {
    this.busy = record.busy; this.dialogs = new Map(record.dialogs.filter(isAnswerableDialog).map(dialog => [dialog.id, dialog]));
    this.emit('event', { type: record.busy ? 'agent_start' : 'agent_settled' });
    for (const dialog of this.dialogs.values()) this.emit('event', dialog);
   }
   else if (record.type === 'response') {
    const request = this.pending.get(record.id); if (!request) return;
    clearTimeout(request.timer); this.pending.delete(record.id);
    record.success ? request.resolve(record.data) : request.reject(Object.assign(Error(record.notDelivered ? 'PI owner rejected command' : 'PI broker rejected command; acceptance may be unknown'), record.notDelivered ? { notDelivered: true, reason: record.reason } : {}));
   } else if (record.type === 'event') {
    this.busy = record.busy;
    if (record.event.type === 'extension_ui_request' && isAnswerableDialog(record.event)) this.dialogs.set(record.event.id, record.event);
    if (record.event.type === 'dialog_answered') this.dialogs.delete(record.event.id);
    if (record.event.type === 'agent_settled') this.dialogs.clear();
    this.emit('event', record.event);
   }
  } }));
  peer.on('close', () => {
   if (this.peer !== peer) return;
   const wasConnected = !this.closed;
   this.closed = true;
   for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(Error('PI broker disconnected; outcome unknown; do not retry automatically')); }
   this.pending.clear();
   if (this.nativeExited) this.emit('exit');
   else {
    if (wasConnected) this.emit('interrupted');
    // Transport loss is NOT process exit. Keep the owner reserved in service's
    // map, reconnect only to this broker, and never respawn/replay a prompt.
    this.scheduleReconnect();
   }
  });
  let hello;
  try {
   await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { peer.destroy(); reject(Error('PI broker connection timed out')); }, HANDSHAKE_MS);
    peer.once('connect', () => { clearTimeout(timer); resolve(); });
    peer.once('error', error => { clearTimeout(timer); reject(error); });
   });
   hello = await this.request('hello', undefined, {}, HANDSHAKE_MS);
   if (this.detached || this.nativeExited || peer.destroyed) throw Error('PI broker unavailable');
   if (descriptor && !this.starting && hello.state.sessionId !== descriptor.id) throw Error('PI broker session identity changed');
  } catch (error) { peer.destroy(); throw error; }
  this.closed = false; this.starting = false;
  this.id = hello.state.sessionId; this.sessionFile = hello.state.sessionFile; this.busy = hello.busy;
  this.dialogs = new Map(hello.dialogs.filter(isAnswerableDialog).map(dialog => [dialog.id, dialog]));
  return hello.state;
 }
 scheduleReconnect() {
  if (this.detached || this.nativeExited || this.retry || !this.id) return;
  this.retry = setTimeout(() => {
   this.retry = undefined;
   if (this.detached || this.nativeExited) return;
   const attachment = this.open({ id: this.id }); this.attached = attachment;
   attachment.then(() => {
    this.emit('reconnected');
    this.emit('event', { type: 'session_info_changed' });
   }, () => this.scheduleReconnect());
  }, 500);
 }
 request(type, data, extra = {}, timeoutMs = 30000) {
  if ((this.closed && type !== 'hello') || !this.peer || this.peer.destroyed || this.pending.size >= 32 || this.peer.writableLength > 1024 * 1024) return Promise.reject(Error('PI broker unavailable'));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
   // An idle prompt can legitimately outlive a transport deadline. Only its
   // actual dispatch has a timeout (owned by RpcOwner); keep the broker receipt.
   const timer = type === 'prompt' && data?.streamingBehavior === 'idle' ? undefined
    : setTimeout(() => { this.pending.delete(id); reject(Error('PI broker timed out; outcome unknown; do not retry automatically')); }, timeoutMs);
   this.pending.set(id, { resolve, reject, timer }); this.peer.write(JSON.stringify({ type, id, data, ...extra }) + '\n');
  });
 }
 async ready() {
  await this.attached;
  const { state, busy } = await this.request('hello', undefined, {}, HANDSHAKE_MS);
  this.id = state.sessionId; this.sessionFile = state.sessionFile; this.busy = busy;
  return state;
 }
 async command(type, data = {}, timeoutMs) {
  await this.attached;
  if (type === 'get_state') {
   const hello = await this.request('hello', undefined, {}, timeoutMs); this.busy = hello.busy;
   // The reservation is authoritative in the broker, including when a prompt
   // acknowledgement was lost before native streaming began. Callers must not
   // infer idle from the native get_state response alone.
   return { ...hello.state, isStreaming: hello.state.isStreaming || hello.busy, brokerBusy: hello.busy };
  }
  return this.request(type, data, {}, timeoutMs);
 }
 async snapshot() { const state = await this.command('get_state'); const entries = await this.command('get_entries'); return { ...entries, busy: this.busy, sessionFile: state.sessionFile, dialogs: [...this.dialogs.values()] }; }
 respondToDialog(id, answer) { return this.request('dialog', undefined, { dialog: id, answer }); }
 detach() { this.detached = true; clearTimeout(this.retry); this.peer?.destroy(); }
 // The operator closed the chat: its own short connection to the broker, with no hello (which asks PI for its state and hangs when PI is
 // unresponsive), no dependence on the shared attachment and no share of its request queue. The broker ends PI and closes the connection
 // only after the process has exited (or says native-exit).
 async abortClose() {
  const endpoint = path.join(this.directory, `.r${this.key}`);
  await privateFile(endpoint, true);
  await new Promise((resolve, reject) => {
   const peer = net.createConnection(endpoint); peer.setEncoding('utf8'); let done = false, exited = false, retried = false;
   const finish = error => { if (done) return; done = true; clearTimeout(timer); peer.destroy(); error ? reject(error) : resolve(); };
   const timer = setTimeout(() => finish(Error('PI broker shutdown timed out; owner retained')), 35000);
   const send = (type, id, data) => peer.write(JSON.stringify({ type, id, data }) + '\n');
   peer.on('error', () => finish(Error('PI broker unavailable; native exit unverified; owner retained')));
   peer.on('data', lineReader({ maxBytes: 1024 * 1024, onInvalid: () => {}, onRecord: record => {
    if (record.type === 'native-exit') { exited = true; finish(); }
    else if (record.type === 'response' && record.id === 'abort-close' && !record.success) {
     // A broker from before this version does not know `abort` on close and refuses while PI is busy. Every version knows the `abort`
     // command: stop the turn that way, give PI a moment to settle, and ask once more.
     if (retried) return finish(Error('PI broker rejected close'));
     retried = true;
     setTimeout(() => { if (!done) send('close', 'abort-close', { abort: true }); }, 2000).unref?.();
    }
   } }));
   // The broker closes the connection after the process has exited; a close without that is not proof of exit.
   peer.on('close', () => finish(exited ? undefined : Error('PI broker channel lost; native exit unverified; owner retained')));
   // `abort` right away as well (every broker knows it): a broker from before this version refuses close while the turn runs.
   peer.on('connect', () => { send('abort', 'abort-turn'); send('close', 'abort-close', { abort: true }); });
  });
  this.nativeExited = true; this.closed = true; this.detached = true; clearTimeout(this.retry); this.peer?.destroy(); this.emit('exit');
 }
 async close({ abort = false } = {}) {
  if (abort) return this.abortClose();
  await this.attached;
  if (this.closed) {
   if (this.nativeExited) return;
   throw Error('PI broker unavailable; native exit unverified; owner retained');
  }
  // The broker closes the connection only AFTER the native process has exited.
  await new Promise((resolve, reject) => {
   const finish = error => { clearTimeout(timer); this.off('exit', exited); this.off('interrupted', interrupted); error ? reject(error) : resolve(); };
   const timer = setTimeout(() => finish(Error('PI broker shutdown timed out; owner retained')), 35000);
   const exited = () => finish(); this.once('exit', exited);
   const interrupted = () => finish(Error('PI broker channel lost; native exit unverified; owner retained')); this.once('interrupted', interrupted);
   // Socket close is expected here, not proof of process death on a broken
   // channel. The broker only deliberately closes after actual native exit.
   this.request('close').catch(error => { if (!this.closed) finish(error); });
  });
 }
}

export async function recoverRpc(directory, { onRetired = () => {} } = {}) {
 const bootId = await currentBootId();
 const registryPath = path.join(directory, 'rpc');
 await mkdir(registryPath, { recursive: true, mode: 0o700 });
 const registry = await lstat(registryPath);
 if (!registry.isDirectory() || registry.isSymbolicLink() || registry.uid !== process.getuid() || registry.mode & 0o077) throw Error('Unsafe PI broker registry');
 const names = (await readdir(registryPath)).filter(name => /^[a-f0-9]{16}\.json$/.test(name));
 const workers = await Promise.all(names.map(async name => {
  try {
   const file = path.join(registryPath, name); await privateFile(file);
   const descriptor = JSON.parse(await readFile(file, 'utf8'));
   if (descriptor.version !== 1 || descriptor.key !== name.slice(0, -5) || !/^[a-zA-Z0-9_-]{1,128}$/.test(descriptor.id) || !path.isAbsolute(descriptor.cwd)) return;
   if (fromEarlierBoot(descriptor.bootId, bootId)) {
    // The old broker cannot run on this boot. Keep its receipt so the
    // selected session stays listed across further gateway restarts as well.
    // No files need to be removed or renamed for recovery to succeed.
    onRetired(descriptor.id);
    return;
   }
   const worker = new PersistentRpc({ directory, descriptor });
   try { await worker.attached; } catch {
    // An admission that never reached native spawn is not an owner: drop it so
    // the same creation identity can be retried, never a second writer.
    if (descriptor.starting === true && await retireUnspawned(directory, descriptor.key)) { worker.detach(); return; }
    // Reserve identity even when the endpoint cannot be reached. Never open a second writer.
    worker.closed = true; worker.scheduleReconnect();
   }
   if (worker.nativeExited) { onRetired(descriptor.id); return; }
   return worker;
  } catch { /* No respawn or prompt replay during recovery. */ }
 }));
 return workers.filter(Boolean);
}
