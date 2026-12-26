import net from 'node:net';
import { registerWorkItems } from './work-item-extension.mjs';
import { registerVoiceTurn, VOICE_FEATURE } from './voice-turn.mjs';
import { displayEvent, lineReader } from './wire-events.mjs';
import { validatePromptImages } from './media.mjs';
import { historyPage, historyOutline, historyAround } from './history-page.mjs';
import { isPrivateBridgeDirectory, openuiContext } from './openui-context.mjs';
import { choices as modelChoices, currentChoice, checkChoice } from './model-choice.mjs';

// A session counts as shown in the WebUI while the bridge is connected, plus a grace period so a gateway
// restart does not flip the system prompt (and lose the prompt cache) twice.
export const GUIDE_GRACE_MS = 5 * 60 * 1000;
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function connectorDirectory(env = process.env, configFile = path.join(homedir(), '.pi/webui.json')) {
  if (env.PI_WEBUI_BRIDGE_DIR) return env.PI_WEBUI_BRIDGE_DIR;
  try {
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    if (config.version !== 1) return;
    return config.bridgeDir ?? path.join(homedir(), '.pi/webui-runtime');
  } catch { return; }
}

/** Thin connector only: the adapter daemon is a separate process. Reads the
 * user service config; PI_WEBUI_BRIDGE_DIR remains available for isolated tests. */
export default function piWebUIConnector(pi) {
  registerWorkItems(pi);
  let socket, retry, generation = 0, active = false, context, bridgeDirectory, promptReserved = false, connected = false, lastConnected = 0;
  const diagnostic = (reason, ctx = context) => console.error(JSON.stringify({ component: 'pi-connector', at: new Date().toISOString(), session: ctx?.sessionManager.getSessionId(), reason }));
  const idleQueue = [];
  const unknownOutcome = () => Object.assign(Error('Native prompt outcome unknown'), { promptOutcomeUnknown: true });
  const rejectIdle = () => { for (const item of idleQueue.splice(0)) item.reject(Error('Connector disconnected before queued prompt was sent')); };
  const drainIdle = () => {
    while (active && connected && context?.isIdle() && !promptReserved && idleQueue.length) {
      const item = idleQueue.shift();
      promptReserved = true;
      try {
        pi.sendUserMessage(item.content, { expandPromptTemplates: true });
        item.resolve({ accepted: true });
      } catch (error) {
        // A synchronous throw does not prove that the message was not accepted.
        // Keep the reservation and discard waiting work rather than replaying.
        item.reject(unknownOutcome());
        rejectIdle();
      }
    }
  };
  // Nonce of the reload admitted by the bridge. The command handler running is the SDK's own proof
  // that this slash command was dispatched; a slash command never starts an agent run, so no
  // agent_settled will release the reservation. A successful reload emits session_shutdown first.
  let reloadNonce;
  pi.registerCommand('webui-reload-runtime', {
    description: 'Reload the native PI runtime from the authenticated WebUI bridge',
    handler: async (args, ctx) => {
      const ours = reloadNonce !== undefined && String(args).trim() === reloadNonce;
      if (ours) reloadNonce = undefined;
      let failed = false;
      try { await ctx.reload(); }
      catch (error) { failed = true; throw error; }
      finally {
        // Still active means this runtime was not replaced (refused, early return or error).
        if (ours && active) {
          promptReserved = false;
          send({ type: 'event', event: { type: 'webui_reload_failed', ...(failed ? {} : { reason: 'not-reloaded' }) } });
          drainIdle();
        }
      }
    },
  });
  const send = record => {
    if (!socket || socket.destroyed) return;
    // Display notifications are disposable, command receipts are not. Never
    // destroy the owner's control channel just because a consumer is slow.
    if (record.type === 'event' && socket.writableLength > 512 * 1024) return;
    if (socket.writableLength > 8 * 1024 * 1024) { diagnostic('response-backpressure'); return; }
    let bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes) > 1024 * 1024) {
      if (record.type !== 'response') return;
      bytes = JSON.stringify({ type: 'response', id: record.id, success: false, reason: 'response-too-large' });
    }
    socket.write(bytes + '\n');
  };
  const voice = registerVoiceTurn(pi, (ctx, receipt) => {
    if (active && ctx.sessionManager.getSessionId() === context?.sessionManager.getSessionId()) send({ type: 'event', event: { type: 'webui_voice_turn', receipt } });
  });
  pi.events?.on('webui:command', event => {
    if (active && context && event.sessionId === context.sessionManager.getSessionId())
      send({ type:'event', event:{ type:'command.status', status:event.status } });
  });
  pi.on('session_start', (_event, ctx) => {
    const directory = connectorDirectory();
    if (!directory || ctx.mode !== 'tui') return;
    const current = ++generation;
    clearTimeout(retry); socket?.destroy(); socket = undefined;
    context = ctx; bridgeDirectory = directory; active = true; connected = false;
    const connect = () => {
      if (!active || current !== generation) return;
      try {
        if (!isPrivateBridgeDirectory(directory)) throw Error('Unsafe bridge directory');
      } catch { retry = setTimeout(connect, 5000); return; }
      const peer = net.createConnection(path.join(directory, 'owners.sock'));
      socket = peer; peer.setEncoding('utf8');
      const registrationTimer = setTimeout(() => { diagnostic('registration-timeout', ctx); peer.destroy(); }, 5000);
      peer.on('connect', () => send({ type: 'register', sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, name: ctx.sessionManager.getSessionName(), features: ['reload-v1', 'history-page-v1', 'image-prompt-v1', 'history-images-v1', 'history-outline-v1', 'session-model-v1', 'slash-commands-v1', 'bounded-events-v1', 'idle-prompt-v1', 'prompt-outcome-v1', VOICE_FEATURE] }));
      peer.on('error', () => diagnostic('socket-error', ctx));
      peer.on('close', () => {
        clearTimeout(registrationTimer);
        if (socket !== peer || current !== generation) return;
        socket = undefined; if (connected) lastConnected = Date.now(); connected = false; rejectIdle();
        diagnostic('socket-closed', ctx);
        if (active) retry = setTimeout(connect, 500);
      });
      peer.on('data', lineReader({ maxBytes: 8 * 1024 * 1024,
        onDiscard: () => diagnostic('oversized-command', ctx),
        onInvalid: () => { diagnostic('invalid-command', ctx); peer.destroy(); },
        onRecord: record => {
          if (socket !== peer || current !== generation) return;
          if (record.type === 'registered') { clearTimeout(registrationTimer); connected = true; lastConnected = Date.now(); diagnostic('registered', ctx); drainIdle(); return; }
          if (record.type !== 'command' || typeof record.id !== 'string') { peer.destroy(); return; }
          void Promise.resolve().then(async () => {
            const { command, data = {} } = record;
            if (command === 'snapshot-page') return { ...historyPage(ctx.sessionManager.getBranch(), ctx.sessionManager.getLeafId(), data.before), busy: !ctx.isIdle(), sessionFile: ctx.sessionManager.getSessionFile?.() };
            if (command === 'history-outline') return historyOutline(ctx.sessionManager.getBranch(), ctx.sessionManager.getLeafId());
            if (command === 'history-around') return historyAround(ctx.sessionManager.getBranch(), ctx.sessionManager.getLeafId(), String(data.id));
            if (command === 'snapshot') return { entries: ctx.sessionManager.getBranch(), busy: !ctx.isIdle(), leafId: ctx.sessionManager.getLeafId(), sessionFile: ctx.sessionManager.getSessionFile?.() };
            if (command === 'reload') {
              if (!ctx.isIdle() || promptReserved) throw Error('Reload requires an idle session');
              promptReserved = true;
              const nonce = reloadNonce = Math.random().toString(36).slice(2);
              // Ack means admitted, not completed. The native command owns reload.
              setTimeout(() => {
                try { pi.sendUserMessage(`/webui-reload-runtime ${nonce}`, { expandPromptTemplates: true }); }
                catch { if (reloadNonce === nonce) { reloadNonce = undefined; promptReserved = false; } send({ type: 'event', event: { type: 'webui_reload_failed' } }); }
              }, 25);
              return { accepted: true, operation: 'reload', completion: 'reconnect-required' };
            }
            if (command === 'slash-commands') return { commands: (pi.getCommands?.() ?? []).filter(command => ['extension', 'skill', 'prompt'].includes(command.source))
              .map(({ name, description, source }) => ({ name, description, ...(source === 'skill' ? { kind: 'skill' } : {}) })) };
            if (command === 'abort') { await ctx.abort(); return { requested: true }; }
            // Model and reasoning of this session (`session-model-v1`): what PI's own picker offers (scoped models when configured), and the same checks as the gateway.
            if (command === 'models' || command === 'choose-model') {
              const scoped = ctx.scopedModels?.length ? ctx.scopedModels.map(item => item.model) : ctx.modelRegistry.getAvailable();
              const models = modelChoices(scoped), current = () => currentChoice(ctx.model, pi.getThinkingLevel());
              if (command === 'models') return { models, current: current() };
              if (!ctx.isIdle() || promptReserved) throw Error('Busy: stop the session or wait');
              const checked = checkChoice(models, current(), { model: data.model, thinking: data.thinking });
              if (checked.refused) throw Error('Model choice refused');
              if (checked.model) { const found = ctx.modelRegistry.find(...checked.model.split('/', 1), checked.model.slice(checked.model.indexOf('/') + 1)); if (!found || !(await pi.setModel(found))) throw Error('Model choice refused'); }
              if (checked.thinking) pi.setThinkingLevel(checked.thinking);
              return { current: current() };
            }
            if (command === 'rename' && typeof data.name === 'string' && data.name.length <= 300) { pi.setSessionName(data.name); return {}; }
            if (command === 'voice-turn') {
              if (promptReserved || idleQueue.length || !voice(ctx, data)) throw Error('Busy: Voice turn not admitted');
              return { accepted: true };
            }
            if (command === 'prompt' && typeof data.text === 'string' && (data.text.trim() || data.images?.length) && data.text.length <= 100000) {
              if (data.mode !== undefined && !['steer', 'followUp', 'idle'].includes(data.mode)) throw Error('Invalid delivery mode');
              const busy = !ctx.isIdle() || promptReserved;
              if (busy && !data.mode && !data.text.startsWith('/')) throw Error('Busy: choose steer or followUp explicitly');
              // Native PI dispatches extension commands, skills and templates.
              // The bridge must not reject input merely because it starts with /.
              const images = validatePromptImages(data.images);
              const content = images.length ? [...(data.text.trim() ? [{ type: 'text', text: data.text }] : []), ...images] : data.text;
              if (data.mode === 'idle') {
                if (idleQueue.length >= 32) throw Error('Idle queue full');
                return new Promise((resolve, reject) => { idleQueue.push({ content, resolve, reject }); drainIdle(); });
              }
              // PI runs registered extension commands immediately, without a model
              // turn or a completion event. sendUserMessage() is fire-and-forget:
              // reserving here would stick forever for a read-only command. Let
              // native isIdle() guard any actual agent work started by the handler.
              // Skills/templates/unknown slash input still reserve like prompts.
              const commandName = data.text.startsWith('/') ? data.text.slice(1).split(' ', 1)[0] : undefined;
              const extensionCommand = commandName !== undefined && pi.getCommands?.().some(item => item.source === 'extension' && item.name === commandName);
              if (!extensionCommand) promptReserved = true;
              try { pi.sendUserMessage(content, { ...(data.mode ? { deliverAs: data.mode } : {}), expandPromptTemplates: true }); }
              catch { throw unknownOutcome(); }
              const deliveryStatus = busy && !extensionCommand && ['steer', 'followUp'].includes(data.mode) ? data.mode === 'steer' ? 'steer-queued' : 'follow-up-queued' : undefined;
              return { accepted: true, ...(deliveryStatus ? { deliveryStatus } : {}) };
            }
            throw Error('Unsupported command');
          }).then(data => { if (socket === peer) send({ type: 'response', id: record.id, success: true, data }); }, error => {
            // WHY it was refused travels as one fixed word (never the message): the dashboard words it for the operator.
            const reason = error?.promptOutcomeUnknown ? 'unknown' : /^Busy:/.test(error?.message) ? 'busy' : /^Invalid delivery mode/.test(error?.message) ? 'invalid-mode' : 'rejected';
            if (socket === peer) send({ type: 'response', id: record.id, success: false, reason });
          });
        }
      }));
    };
    connect();
  });
  // Tell the agent the WebUI renders ```openui blocks. Only while this session is connected to the
  // WebUI (otherwise the block would show as plain code), and never twice in one prompt.
  pi.on('before_agent_start', event => {
    const shown = active && (connected || lastConnected > 0 && Date.now() - lastConnected < GUIDE_GRACE_MS);
    if (!shown || typeof event?.systemPrompt !== 'string' || event.systemPrompt.includes('<webui_openui>\n')) return;
    return { systemPrompt: event.systemPrompt + '\n\n<webui_openui>\n' + openuiContext(bridgeDirectory) + '\n</webui_openui>' };
  });
  for (const name of ['agent_start', 'agent_settled', 'message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'session_info_changed', 'ui_prompt_start', 'ui_prompt_end']) {
    pi.on(name, event => { if (name === 'agent_settled') { promptReserved = false; drainIdle(); } if (active && context) send({ type: 'event', event: displayEvent(event) }); });
  }
  pi.on('session_shutdown', () => { active = false; generation++; connected = false; lastConnected = 0; promptReserved = false; rejectIdle(); clearTimeout(retry); socket?.destroy(); socket = undefined; context = undefined; });
}
