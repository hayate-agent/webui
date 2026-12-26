import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const commandExtension = fileURLToPath(new URL('./rpc-commands.mjs', import.meta.url));
import { displayEvent, lineReader } from './wire-events.mjs';
import { VOICE_COMMAND, voicePrompt } from './voice-turn.mjs';

const notDispatched = Symbol('notDispatched');

/** A browser-created PI session has one RPC owner. Terminal clients must attach
 * through the adapter, not resume the same active file with a second PI. */
export class RpcOwner extends EventEmitter {
  pending = new Map();
  dialogs = new Map();
  idleQueue = [];
  idleInFlight = false;
  idleBlocked = false;
  constructor({ cwd, executable = 'pi', spawnProcess = spawn, sessionDir, forkFrom, resume, noSession = false, shutdownTimeoutMs = 30000 }) {
    super();
    this.cwd = cwd;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.exitPromise = new Promise(resolve => { this.resolveExit = resolve; });
    this.child = spawnProcess(executable, ['--mode', 'rpc', '--extension', commandExtension, ...(noSession ? ['--no-session'] : []), ...(sessionDir ? ['--session-dir', sessionDir] : []), ...(forkFrom ? ['--fork', forkFrom] : []), ...(resume ? ['--session', resume] : [])], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const decoder = new StringDecoder('utf8');
    const consume = lineReader({ maxBytes: 16 * 1024 * 1024,
      onDiscard: () => this.emit('diagnostic', { at: new Date().toISOString(), session: this.id, reason: 'oversized-rpc-frame-discarded' }),
      onInvalid: () => this.emit('diagnostic', { at: new Date().toISOString(), session: this.id, reason: 'invalid-rpc-frame-discarded' }),
      onRecord: record => {
        if (record.type === 'response') {
          const request = this.pending.get(record.id);
          if (!request) return;
          clearTimeout(request.timer); this.pending.delete(record.id);
          if (!record.success && request.isPrompt) {
            this.idleBlocked = true;
            this.rejectIdle('PI queued delivery stopped; previous outcome may be unknown');
          }
          // A handled command may never emit agent_settled (e.g. /status).
          // Release only this submission's reservation, not work started by it.
          if ((!record.success || record.data?.disposition === 'handled') && request.promptReservation && this.promptReservation === record.id) {
            this.promptReservation = undefined; this.busy = this.observedBusy === true;
          }
          if (request.reload) this.reloadReserved = false;
          if (request.reload && this.reloadError) request.reject(Object.assign(Error('PI reload failed'), { nativeError: this.reloadError }));
          else if (record.success) request.resolve(request.reload ? { accepted: true, operation: 'reload', completion: 'completed' } : record.data);
          else request.reject(Object.assign(Error(request.isPrompt ? 'PI prompt outcome unknown; do not retry automatically' : 'PI rejected command'), { nativeError: typeof record.error === 'string' ? record.error.slice(0, 2000) : undefined }));
          if (request.isPrompt) this.drainIdle();
        } else {
          if (record.type === 'extension_error' && record.extensionPath === 'command:webui-rpc-reload') this.reloadError = String(record.error ?? 'Native reload failed').slice(0, 2000);
          if (record.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(record.method) && typeof record.id === 'string') {
            const dialog = { ...record, expiresAt: record.timeout ? Date.now() + record.timeout : undefined };
            this.dialogs.set(record.id, dialog);
          }
          if (record.type === 'compaction_end' && this.compactReserved && record.errorMessage) {
            this.compactionFailure = /refusal|safeguards/i.test(record.errorMessage) ? 'provider-refused' : 'failed';
          }
          if (record.type === 'agent_settled') this.dialogs.clear();
          if (record.type === 'agent_start') { this.observedBusy = true; this.busy = true; }
          if (record.type === 'agent_settled') { this.observedBusy = false; this.busy = !!this.compactReserved; this.promptReservation = undefined; }
          if (record.type === 'agent_settled') this.drainIdle();
          this.emit('event', displayEvent(record));
        }
      }
    });
    this.child.stdout.on('data', bytes => consume(decoder.write(bytes)));
    this.child.stdout.on('end', () => consume(decoder.end()));
    this.child.stderr.resume();
    const exited = () => {
      if (this.exited) return;
      this.exited = true; this.fail(); this.resolveExit(); this.emit('exit');
    };
    this.child.on('error', () => { this.fail(); if (!this.child.pid) exited(); });
    this.child.on('exit', exited);
    this.child.stdin.on('error', () => this.fail());
  }
  fail() {
    this.closed = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(Error('PI RPC disconnected; outcome may be unknown')); }
    this.pending.clear();
    this.rejectIdle('PI RPC disconnected before queued prompt was sent');
  }
  rejectIdle(message) {
    for (const item of this.idleQueue.splice(0)) item.reject(Object.assign(Error(message), { notDelivered: true, reason: 'idle-unavailable' }));
  }
  drainIdle() {
    if (this.closed || this.closing || this.idleBlocked || this.idleInFlight || this.busy || this.reloadReserved || this.compactReserved || !this.idleQueue.length || [...this.pending.values()].some(request => request.isPrompt)) return;
    const item = this.idleQueue.shift();
    this.idleInFlight = true;
    this.command('prompt', item.data, item.timeout).then(item.resolve, error => {
      if (!error?.[notDispatched]) {
        this.idleBlocked = true;
        this.rejectIdle('PI queued delivery stopped; previous outcome may be unknown');
      }
      item.reject(error);
    }).finally(() => { this.idleInFlight = false; this.drainIdle(); });
  }
  async startCompaction(data = {}) {
    if (Object.keys(data).some(key => key !== 'customInstructions') || data.customInstructions !== undefined && (typeof data.customInstructions !== 'string' || data.customInstructions.length > 4000)) throw Error('Invalid compaction instructions');
    if (this.busy || this.compactReserved || this.reloadReserved) throw Error('PI busy: compaction refused');
    // Reserve BEFORE awaiting state: a second client must not race admission.
    this.compactReserved = true; this.compactionFailure = undefined; this.busy = true;
    try {
      const state = await this.command('get_state');
      this.observedBusy = state.isStreaming || state.isCompacting || !!state.pendingMessageCount;
      if (this.observedBusy) throw Error('PI busy: compaction refused');
      const operation = this.command('compact', data, 0);
      void operation.then(() => {
        this.emit('event', { type: 'webui_compaction_end', success: true });
      }, () => {
        this.emit('event', { type: 'webui_compaction_end', success: false, reason: this.compactionFailure ?? 'failed' });
      }).finally(() => {
        this.compactReserved = false; this.observedBusy = false; this.busy = false;
        this.emit('event', { type: 'agent_settled' }); this.drainIdle();
      });
      this.emit('event', { type: 'webui_compaction_start' });
      return { accepted: true, operation: 'compact', completion: 'event' };
    } catch (error) {
      this.compactReserved = false; this.busy = this.observedBusy === true;
      throw error;
    }
  }
  command(type, data = {}, timeout = 30000) {
    if (this.closed || this.closing || this.pending.size >= 32 || this.child.stdin.writableLength > 1024 * 1024) return Promise.reject(Object.assign(Error('PI RPC unavailable'), { [notDispatched]: true }));
    if (this.reloadReserved && ['reload', 'prompt', 'compact', 'fork', 'set_model', 'set_thinking_level', 'abort'].includes(type)) return Promise.reject(Error('PI busy: reload in progress'));
    if (this.compactReserved && ['reload', 'prompt', 'fork', 'set_model', 'set_thinking_level', 'abort'].includes(type)) return Promise.reject(Error('PI busy: compaction in progress'));
    if (type === 'prompt' && data.streamingBehavior === 'idle') {
      if (this.idleBlocked || this.idleQueue.length >= 32) return Promise.reject(Object.assign(Error('PI idle queue unavailable'), { notDelivered: true, reason: this.idleBlocked ? 'idle-unavailable' : 'idle-capacity' }));
      const { streamingBehavior, ...prompt } = data;
      return new Promise((resolve, reject) => { this.idleQueue.push({ data: prompt, timeout, resolve, reject }); this.drainIdle(); });
    }
    if (type === 'prompt' && !data.streamingBehavior && this.busy && !data.message?.startsWith('/')) return Promise.reject(Error('PI busy: choose steer or followUp explicitly'));
    if (type === 'voice-turn') {
      if (this.busy || this.promptReservation || this.reloadReserved || this.compactReserved || this.idleQueue.length) return Promise.reject(Error('PI busy: Voice waits for an idle session'));
      if (!voicePrompt(data.id, data.text)) return Promise.reject(Error('Invalid Voice turn'));
      type = 'prompt'; data = { message: `/${VOICE_COMMAND} ${JSON.stringify({ id: data.id, text: data.text })}` };
    }
    const reload = type === 'reload';
    if (reload && (this.busy || this.promptReservation)) return Promise.reject(Error('PI busy: reload waits for the current response to finish'));
    if (reload) {
      // Execute an awaited extension command: the RPC protocol has no reload
      // record, while its command context exposes the native session.reload().
      this.reloadError = undefined; this.reloadReserved = true;
      type = 'prompt'; data = { message: '/webui-rpc-reload' };
    }
    // Reserve ownership immediately, before asynchronous provider events arrive.
    // Native RPC still enforces its own busy contract as a second boundary.
    const reserves = type === 'prompt' && !this.busy;
    const id = randomUUID();
    if (type === 'prompt') this.busy = true;
    if (reserves) this.promptReservation = id;
    return new Promise((resolve, reject) => {
      // Long maintenance commands retain their reservation until a native receipt
      // or process exit, never until an arbitrary transport deadline.
      const timer = timeout ? setTimeout(() => {
        // Caller timeout is not native completion. Retain reload correlation so
        // a late receipt can release its reservation without replaying it.
        if (!reload) this.pending.delete(id);
        if (type === 'prompt' && !reload) { this.idleBlocked = true; this.rejectIdle('PI queued delivery stopped; previous outcome may be unknown'); }
        reject(Error('PI RPC timed out; outcome unknown; do not retry automatically'));
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer, promptReservation: reserves, reload, isPrompt: type === 'prompt' && !reload });
      this.child.stdin.write(JSON.stringify({ ...data, id, type }) + '\n');
    });
  }
  async ready() {
    const state = await this.command('get_state');
    this.id = state.sessionId; this.busy = state.isStreaming || state.isCompacting; this.sessionFile = state.sessionFile;
    return state;
  }
  async snapshot() {
    const state = await this.command('get_state');
    const entries = await this.command('get_entries');
    this.observedBusy = state.isStreaming || state.isCompacting;
    this.busy = this.observedBusy || !!this.promptReservation || !!this.compactReserved;
    return { ...entries, busy: this.busy, sessionFile: state.sessionFile, dialogs: [...this.dialogs.values()].filter(dialog => !dialog.expiresAt || dialog.expiresAt > Date.now()) };
  }
  respondToDialog(id, answer) {
    const dialog = this.dialogs.get(id);
    if (!dialog || dialog.expiresAt && dialog.expiresAt <= Date.now() || this.closed || this.closing) throw Error('PI dialog expired or disconnected');
    const response = { type: 'extension_ui_response', id };
    if (answer.cancelled === true) response.cancelled = true;
    else if (dialog.method === 'confirm' && typeof answer.confirmed === 'boolean') response.confirmed = answer.confirmed;
    else if (['input', 'editor', 'select'].includes(dialog.method) && typeof answer.value === 'string' && answer.value.length <= 100000 && (dialog.method !== 'select' || dialog.options?.includes(answer.value))) response.value = answer.value;
    else throw Error('Invalid PI dialog response');
    if (this.child.stdin.writableLength > 1024 * 1024) throw Error('PI input busy');
    // First answer wins across browser/console clients. The RPC UI subprotocol
    // has no command acknowledgement; do not promise durable acceptance.
    this.dialogs.delete(id);
    this.child.stdin.write(JSON.stringify(response) + '\n');
    this.emit('event', { type: 'dialog_answered', id });
    return { submitted: true };
  }
  close({ abort = false } = {}) {
    if (this.exited) return Promise.resolve();
    // A polite close that is already under way (a reload, a release) does not give the operator's close less force: it is upgraded.
    if (this.closePromise) { if (abort && !this.aborting) this.escalate(); return this.closePromise; }
    this.closing = true;
    this.rejectIdle('PI closing before queued prompt was sent');
    // Stop whatever is running, then end PI: stdin first (PI exits by itself), SIGTERM and SIGKILL on the child process this owner itself
    // holds if it does not (a handle, never a pid lookup). Only a persistent failure to exit keeps ownership.
    if (abort && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) { try { this.child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n'); } catch { /* PI is going away anyway */ } }
    if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) this.child.stdin.end();
    this.closePromise = new Promise((resolve, reject) => {
      this.rejectClose = reject; this.armCloseDeadline(abort ? 16000 : this.shutdownTimeoutMs);
      this.exitPromise.then(() => { clearTimeout(this.closeTimer); this.clearEscalation(); resolve(); });
    });
    if (abort) this.escalate();
    return this.closePromise;
  }
  armCloseDeadline(ms) {
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      this.closePromise = undefined; this.aborting = false; this.clearEscalation();
      this.rejectClose?.(Error('PI shutdown timed out; owner retained until process exit'));
    }, ms);
  }
  // abort + SIGTERM after a short grace period, SIGKILL shortly after. Idempotent. A polite close that is already under way gets the
  // deadline it needs for the escalation to run.
  escalate() {
    if (this.aborting || this.exited) return;
    this.aborting = true;
    if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) { try { this.child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n'); } catch { /* going away */ } }
    const grace = Math.min(this.shutdownTimeoutMs, 3000);
    this.escalation = [setTimeout(() => { try { this.child.kill('SIGTERM'); } catch { /* gone */ } }, grace), setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } }, grace + 3000)];
    this.armCloseDeadline(grace + 13000);
  }
  clearEscalation() { for (const t of this.escalation ?? []) clearTimeout(t); this.escalation = undefined; }
}
