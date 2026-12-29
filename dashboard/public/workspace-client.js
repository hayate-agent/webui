import { openActionMenu } from './ui/menu.jsx';
import { lifecyclePresentation, setText } from './agent-header.js';
import { openWorkspaceDialog } from './ui/dialog.jsx';
import { pickDirectory } from './dir-picker.js';
import { recentFolders, rememberFolder, startFolder, setStartFolder } from './folder-preferences.js';
import { canChooseDirectory, canChangeChatDirectory, changeDirectoryRequest, canControlTurn, canCreateDirectory, directoryRequest, makeDirectoryRequest, stopRequest, canBindSessions, sessionBindingRequest, dialogAnswerRequest, captureDeliveryIntent, deliveryModeOptions, rejectUnsupportedIdle } from './agent-kind.js';
import { createComposer } from './ui/composer.jsx';
import { createMediaDrafts, uploadImageChunks } from './media-drafts.js';
import { choiceToSend, modelOutcome, readBackOutcome, handoverMessage, awaitStartup, sidebarState } from '/startup-request.js';
import { renderChatMessage, renderLiveThinking, renderLiveTool, tickElapsed } from './ui/message.jsx';
import { holds, defer } from './selection-guard.js';
import { setupMobileNavigation } from './mobile-nav.js';
import { createSessionCard } from './ui/session-card.jsx';
import { settleReceipts } from './receipts.js';
import { messageStatusBadge, renderMessageStatus } from './message-status.js';
import { deliveryReceipt, resolveSubmission, retrySubmission } from './submission-retry.js';
import { issueOpId } from './command-channel.js';
import { pendingMessages, newestTime, splitReceipts, liveRows } from './pending-order.js';
import { renderContextMeter } from './ui/context-meter.jsx';
import { openModelPicker } from './ui/model-picker.jsx';
import { rowButtonClass, headingButtonClass, iconButtonClass, actionRowClass, disclosureClass } from './ui/button-class.js';
import { styleControl, styleAlert } from './ui/control-class.js';
import { createAccountMenu } from './account-menu.js';
// Optional frontend projection. No project/agent/secret domain state is stored here.
import { createClient } from '../client.js';
import { createLiveTransport } from './live-transport.js';
import { createChatOutboxClient, isExplicitUnsupported } from './chat-outbox-client.js';
import { discoverAgent, mergeSnapshot, keepKnown, failedSnapshot } from './agent-discovery.js';
import { watchReload } from './reload-watch.js';
import { createHistoryViewport } from './history-viewport.js';
import { openMyMessages } from './my-messages.js';
import { createTimelineRail } from './timeline-rail.js';
import { createPinnedMessage } from './pinned-message.js';
import { pinKey, pinnedOf, unpinnedOf, dropBefore, movePatch, stepPatch } from './pin-order.js';
import { createWorkPanel, WORK_FEATURE, ORDER_FEATURE, ORDER_ASK } from './work-panel.js';
import { renderOrders, mergeOrderSources } from './orders-view.js';
import { backgroundJobCommand, canBackgroundJobs } from './background-job-command.js';
import { jobOutcome, renderJobControls } from './workspace-job-controls.js';
import { createAgentControls } from './agent-controls.js';
import { renderWorkDetail } from './work-detail.js';
import { sharedLayout } from './layout-state.js';
import { renderRunList } from './work-history.js';
import { createResumeBar, RESUME_FEATURE, RESUME_REFUSALS, SEND_REFUSALS } from './resume-bar.js';
import { createRefreshHealth } from './refresh-health.js';
import { createStreamState, visibleLiveText } from './stream-state.js';
import { appendNewer, prependOlder, chronological } from './history-window.js';
import { mergeOutline, loadedOutline } from './rail-marks.js';
import { createChatCache } from './chat-cache.js';
import { confirmAction } from './ui/confirm-dialog.jsx';
import { actionsFor, replyTarget, withReply, splitReply, copyText, copyToClipboard, REACTION_EMOJIS, reactionsOf } from './message-actions.js';
import { createSelect } from './ui/select.jsx';
import { createTransientNotice } from './transient-notice.js';
import { SORTS, sortSessions } from './session-sort.js';
import { createNavigation } from './navigation.js';
import { createImageLoader, hydrateImages } from './image-loader.js';
import { withDashboardContext } from './dashboard-context.js';
import { createDashboardStage, dashboardChip } from './dashboard-stage.js';
import { createDock, dockIcon } from './dock.js';
import { preferences } from './preferences.js';
import { openAppearance } from './appearance.js';
import { SORT_MODES, sortOf, customOrderOf, sortChats, dormantHours, hasOwnDormant, splitDormant, nextDormantAt, reorder, parseHours, chatKey, DEFAULT_DORMANT_HOURS } from './chat-order.js';
import { createAgentManagement } from './agent-management.js';
import { installSpeechInput } from './speech-input.js';
import { installVoiceConversation } from './voice-conversation.js';
import { sendsOnEnter, labelEnterKey } from './enter-to-send.js';
import { mountSlashCompletion } from './slash-completion.js';
import { installTouchGestures } from './touch-gestures.js';
const openSpeechSettings = async notice => (await import('/speech-settings.js')).openSpeechSettings(notice);
const openDueSettings = async options => (await import('/work-items-due-settings.js')).openDueSettings(options);
import { syncCentralWorkItems, stableUuid } from './work-items-central.js';
export { discoverAgent };

export async function mountWorkspace({ request, notice, markdown, updates, requestUpdates }) {
  let transport;
  const workspace = await createClient(request).workspace({ command: frame => transport?.command(frame) ?? false });
  const { capabilities, serverOffsetMs, peerRequest: requestPeer } = workspace;
  const peerRequest = async (agentId, capability, input) => {
    const result = await requestPeer(agentId, capability, input);
    if (capability === 'messages' && ['read', 'around'].includes(input?.action) && Array.isArray(result?.messages)) {
      for (const message of result.messages) {
        if (!message.truncated || !Number.isSafeInteger(message.textLength) || message.textLength > 4 * 1024 * 1024) continue;
        // Complete the text before caching, parsing Markdown or computing copy/reply actions.
        let text = message.text;
        try {
          for (let n = 0; n < 64 && text.length < message.textLength; n++) {
            const part = await requestPeer(agentId, 'messages', { action: 'around', streamId: input.streamId, messageId: message.id, textOffset: text.length });
            if (part.messageId !== message.id || part.offset !== text.length || typeof part.chunk !== 'string' || !part.chunk || text.length + part.chunk.length > message.textLength) break;
            text += part.chunk;
            if (part.done && text.length === message.textLength) { message.text = text; delete message.truncated; break; }
          }
        } catch { /* Offline or older bridge: retain the visibly marked preview. */ }
      }
    }
    return result;
  };
  if (capabilities.workspaces !== 1) return;
  // The own agent is a regular protocol agent. Only the backend transport knows
  // that `local` is not a paired peer; all feature/render/action paths are shared.
  const unifiedLocal = capabilities['local-agent-protocol-v1'] === 1 && capabilities['local-agent'] !== false;
  const ownAgentId = unifiedLocal ? 'local' : undefined;
  const $ = id => document.getElementById(id);
  const node = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return styleControl(e); };
  const run = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(e => notice(e.message));
  const button = (text, fn) => { const e = node('button', text); e.type = 'button'; e.title = text; e.onclick = run(fn); return e; };
  const withClass = (element, classes) => { element.classList.add(...classes.split(' ')); return element; };
  const workspaceIconButton = (icon, label, fn, classes = iconButtonClass) => {
    const control = withClass(button('', fn), `workspace-icon-button ${classes}`);
    control.setAttribute('aria-label', label); control.title = label; control.append(dockIcon(icon));
    return control;
  };
  let state, projectId, streamId, events, visible = false;
  let remoteSelection, remoteRefreshing = false, browsingAgent, resyncStream = false;
  let localHistory;
  // The dashboard of the shown chat sits above the history; openui blocks inside the history are chips that point to it.
  const layout = sharedLayout();
  const dock = createDock();
  let autoFolded, syncDock = () => {};   // set below, once the Agents panel exists
  const stage = createDashboardStage({ markdown: text => markdown(text), layout, onChange: () => syncDock() });
  layout.onChange(() => { stage.refresh(); syncDock(); });
  const chatMarkdown = (text, options) => markdown(text, { chip: source => dashboardChip(stage, source), ...options });
  // The answer being written counts for the dashboard as soon as a block in it is complete (not only when the answer ends).
  const labels = new Map(Object.entries({
    accepted:'Accepted', running:'Running', waiting:'Waiting', input:'Input needed',
    completed:'Completed', failed:'Failed', cancelled:'Cancelled', blocked:'Blocked', unknown:'Status unknown',
  }));
  function commandLabel(row) {
    if (typeof row?.command !== 'string' || !/^[\w.:-]{1,80}$/.test(row.command) || !labels.has(row.state)) return '';
    return '/' + row.command + ' · ' + labels.get(row.state);
  }
  const openCommands = new Set();
  function commandRows(fragment, rows, stale = false) {
    if (!Array.isArray(rows)) return;
    const valid = rows.slice(-12).filter(commandLabel);
    for (const row of valid) {
      const uncertain = stale && ['accepted','running','waiting','input'].includes(row.state);
      const details = [commandLabel(uncertain ? {...row,state:'unknown'} : row)];
      if (typeof row.phase === 'string' && row.phase) details.push(row.phase.slice(0,120));
      if (Number.isSafeInteger(row.done) && row.total > 0 && Number.isSafeInteger(row.total)) details.push(row.done + '/' + row.total);
      if (Number.isFinite(row.at)) {
        if (Number.isFinite(row.started) && row.at >= row.started) details.push(Math.floor((row.at-row.started)/1000) + 's');
        details.push('Last update ' + new Date(row.at).toLocaleTimeString());
      }
      const item = node('details',undefined,'workspace-context');
      const summary = node('summary');
      const line = node('span',details.join(' · '));
      line.setAttribute('role','status');
      summary.append(line);
      item.append(summary);
      const phases = Array.isArray(row.steps) ? row.steps.slice(-8).filter(step => typeof step === 'string').map(step => step.slice(0,120)) : [];
      item.append(node('p',phases.join(' → ') || 'No further steps reported.'));
      item.open = openCommands.has(row.runId);
      item.ontoggle = () => {
        if (!item.isConnected) return;
        if (item.open) openCommands.add(row.runId); else openCommands.delete(row.runId);
        if (openCommands.size > 64) openCommands.delete(openCommands.values().next().value);
      };
      fragment.append(item);
    }
  }
  // Status runs are independent of user-message receipts. Put each run at its
  // start time in the same virtualized history, not in the live footer.
  const withCommands = (messages, commands, stale = false) => chronological([
    ...messages,
    ...(Array.isArray(commands) ? commands : []).slice(-12).filter(row => commandLabel(row) && typeof row.runId === 'string')
      .map(row => ({ id: `command-status:${row.runId}`, order: row.started ?? row.at, commandStatus: row, commandStale: stale })),
  ]);
  function renderCommand(message) {
    const fragment = document.createDocumentFragment();
    commandRows(fragment, [message.commandStatus], message.commandStale);
    return fragment.firstChild;
  }
  const liveMessage = activity => {
    const text = visibleLiveText(activity?.text);
    return text ? { id: 'live-answer', role: 'assistant', text, live: true, at: activity.textAt } : null;
  };
  const withLive = (messages, activity) => {
    const preview = liveMessage(activity);
    return preview ? chronological([...messages, preview]) : messages;
  };
  const stageChat = selection => ({ key: `${selection.agentId}:${selection.streamId}`, context: { agentId: selection.agentId, streamId: selection.streamId, request: (capability, input) => peerRequest(selection.agentId, capability, input), startChat: task => startTaskChat(selection, task), sendMessage: text => sendChatMessage(selection, text) } });
  const clearLocalHistory = () => { if (localHistory) imageLoader.clear(); localHistory?.viewport.destroy(); localHistory = undefined; stage.update([], {}); };
  // A conversation on this dashboard's OWN agent (no agentId) reads images through its own GET route;
  // a registered agent uses the relay read path. Both return the same bounded chunk shape.
  const imageLoader = createImageLoader({ fetchChunk: (chunk, scope) => scope.agentId
    ? peerRequest(scope.agentId, 'messages', { action: 'image-read', streamId: scope.streamId, ...chunk })
    : request(`/api/workspace/streams/${encodeURIComponent(scope.streamId)}/image?${new URLSearchParams({ message: chunk.messageId, index: String(chunk.index), offset: String(chunk.offset) })}`) });
  // Tools for generated dashboards on this dashboard's OWN agent: reads poll over GET, everything else is a POST.
  const localToolRequest = (capability, input) => {
    if (capability !== 'messages' || input.action !== 'dashboard-tools') return Promise.reject(new Error('Unsupported dashboard request'));
    const read = input.op === 'list' || input.op === 'call' && input.readOnly === true;
    return read ? request(`/api/workspace/dashboard-tools?${new URLSearchParams({ input: JSON.stringify(input) })}`) : request('/api/workspace/dashboard-tools', input);
  };
  const clearRemote = () => { workPanel.open(undefined); resumeBar.show(false); imageLoader.clear(); remoteSelection?.viewport?.destroy(); remoteSelection = undefined; clearLocalHistory(); connectionStatus.hidden = true; meterSlot?.replaceChildren(); };
  let agentRoster = [], navigationRevision = 0, peerState, creatingModelChat = false, management = false;
  const newest = (a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) || a.id.localeCompare(b.id);
  const remoteProjects = new Map(), agentSnapshots = new Map();
  let assignments=[];
  const assignmentFor=(agent,s)=>assignments.find(e=>e.agent===agent && ((e.stream && (e.stream===s.id||e.stream===s.previousStreamId))||(e.creationKey && e.creationKey===s.creationKey)));
  async function loadAssignments(){
    const result=await request('/api/work-items/v1/assignment-index');
    assignments=result.entries??[];treeSignature=undefined;renderTree();
    return assignments.flatMap(e=>{
      if(e.stream){const saved=agentSnapshots.get(e.agent)?.streams?.find(s=>s.previousStreamId===e.stream);return saved?[{...e,previous:e.stream,stream:saved.id,readOnly:true}]:[e];}
      const s=agentSnapshots.get(e.agent)?.streams?.find(s=>e.creationKey && s.creationKey===e.creationKey);
      return s?[{...e,stream:s.id}]:[];
    });
  }
  const chatCache = createChatCache();
  // Hidden items are a per-operator preference stored on the server (see preferences.js), so every browser shows the same sidebar.
  let hiddenAgents = new Set(preferences.value.hidden);
  preferences.onChange(value => { if (value.hidden.length !== hiddenAgents.size || value.hidden.some(key => !hiddenAgents.has(key))) hiddenAgents = new Set(value.hidden); renderTree(); });
  // One preference set for three levels. Agent ids are stored unchanged (older
  // browsers keep working); projects and chats are `project:<agent>:<id>` / `chat:<agent>:<id>`.
  // Pinned chats stand at the top of their agent's list, in the operator's order (kept on the server like the hidden items).
  const pinnedKeys = () => preferences.value.pinned ?? [];
  // Order of the agents in the sidebar (drag an agent header); kept per browser. Unknown agents follow in their natural order.
  const agentOrder = () => { try { const value = JSON.parse(localStorage.getItem('workspace.agent-order') ?? '[]'); return Array.isArray(value) ? value.filter(id => typeof id === 'string') : []; } catch { return []; } };
  const REMOTE_STREAM = 'application/x-hayate-remote-stream', AGENT_GROUP = 'application/x-hayate-agent';
  // The drag in progress (dataTransfer cannot be read while dragging over): drop targets show only what THIS drag may do, and the
  // sidebar is not redrawn under the pointer (a redraw would drop the dragged row and its dragend).
  let drag = null, redrawAfterDrag = false;
  const ownerOf = agentId => agentId ?? 'local';
  const DROP_MARKS = ['is-drop-before', 'is-drop-after', 'is-drop-last', 'is-drop-target'];
  const clearDropMarks = () => { for (const mark of tree.querySelectorAll(DROP_MARKS.map(name => `.${name}`).join(','))) mark.classList.remove(...DROP_MARKS); };
  function beginDrag(value) {
    drag = value;
    // Reveal the drop zones one tick later: changing the layout inside dragstart can cancel the drag.
    setTimeout(() => { if (drag !== value || value.kind !== 'chat') return; for (const group of tree.querySelectorAll('.workspace-agent-group')) group.classList.toggle('dnd-home', group.dataset.agentId === value.agentId); }, 0);
  }
  function endDrag() {
    if (!drag) return;
    drag = null; clearDropMarks();
    for (const item of tree.querySelectorAll('.is-dragging')) item.classList.remove('is-dragging');
    for (const group of tree.querySelectorAll('.dnd-home')) group.classList.remove('dnd-home');
    if (redrawAfterDrag) { redrawAfterDrag = false; renderTree(); }
  }
  document.addEventListener('dragend', endDrag); document.addEventListener('drop', endDrag);
  // Warm the page cache for the chat the pointer is on (hover/focus only: nothing is read in advance for chats nobody points at, so a
  // weak line carries no speculative traffic). Bounded: at most 2 reads in flight, each chat at most every 60 s, failures are ignored.
  const prefetched = new Map(); let prefetching = 0;
  function prefetchRemote(agentId, streamId) {
    const key = `${agentId}:${streamId}`, now = Date.now();
    if (document.hidden || prefetching >= 2 || now - (prefetched.get(key) ?? 0) < 60000 || remoteSelection?.agentId === agentId && remoteSelection.streamId === streamId) return;
    prefetched.set(key, now); prefetching++;
    peerRequest(agentId, 'messages', { action: 'read', streamId }).then(page => { if (page && !page.stale) chatCache.set(key, page); }, () => prefetched.delete(key)).finally(() => { prefetching--; });
  }
  // A live event for a chat that is NOT open: its cached page is outdated now. Re-read it in the background (trailing 1.5 s debounce,
  // only chats already in the cache, so the set stays bounded) so that the next switch paints the current state at once.
  const refreshTimers = new Map();
  function refreshCachedChat(agentId, streamId) {
    const key = `${agentId}:${streamId}`;
    if (refreshTimers.has(key) || !chatCache.get(key)) return;
    refreshTimers.set(key, setTimeout(() => {
      refreshTimers.delete(key);
      if (document.hidden || remoteSelection?.agentId === agentId && remoteSelection.streamId === streamId) return;
      peerRequest(agentId, 'messages', { action: 'read', streamId }).then(page => { if (page && !page.stale) chatCache.set(key, page); }, () => {});
    }, 1500));
  }
  // Move a chat of a connected agent into one of ITS projects (null = out of any project), exactly like the chat's own menu.
  async function moveRemoteStream(agentId, streamId, projectId) {
    const features = [...(agentRoster.find(item => item.id === agentId)?.features ?? []), ...(agentSnapshots.get(agentId)?.features ?? [])];
    if (!features.includes('organize-streams') || projectId === null && !features.includes('standalone-chats')) return notice('This agent does not allow moving chats into or out of projects.');
    try { await peerRequest(agentId, 'streams', { action: 'move', streamId, projectId }); await showAgentStreams(agentId); }
    catch (error) { notice(`The chat could not be moved: ${error.message}`); }
  }
  const isPinned = (agentId, id) => pinnedKeys().includes(pinKey(agentId, id));
  const savePins = patch => preferences.update(patch).catch(error => notice(`Pinned chats could not be saved: ${error.message}`));
  // Menu entries of a chat: pin / unpin, and for a pinned one a step up or down (the keyboard way to reorder).
  function pinItems(stream, agentId) {
    const key = pinKey(agentId, stream.id), list = pinnedKeys();
    if (!list.includes(key)) return [['Pin to top', () => savePins({ pin: [key] })]];
    const up = stepPatch(list, key, -1), down = stepPatch(list, key, 1);
    return [['Unpin', () => savePins({ unpin: [key] })], ...(up ? [['Move pin up', () => savePins(up)]] : []), ...(down ? [['Move pin down', () => savePins(down)]] : [])];
  }
  const hideKey = (kind, agentId, id) => `${kind}:${agentId ?? 'local'}:${id}`;
  const isHidden = (kind, agentId, id) => hiddenAgents.has(hideKey(kind, agentId, id));
  function setAgentHidden(id, hidden) {
    // Applied at once; if the server refuses, the preferences roll back and the sidebar follows.
    preferences.update(hidden ? { hide: [id] } : { show: [id] }).catch(error => notice(`Sidebar preference could not be saved: ${error.message}`));
  }
  async function newAgentChat(id) {
    agentPicker.value = id;
    const loading = agentPicker.onchange();
    // The change handler binds the draft in its first microtask. Never wait
    // for the agent's lists or steal focus back after a later navigation.
    await Promise.resolve();
    if (browsingAgent === id && !remoteSelection) input.focus();
    return loading;
  }

  const startupRequest = (agentId, input, stillCurrent = () => true) => {
    const features = agentSnapshots.get(agentId)?.features ?? agentRoster.find(agent => agent.id === agentId)?.features ?? [];
    if (!features.includes('async-chat-create-v1')) return peerRequest(agentId, 'streams', input);
    const revision = navigationRevision;
    return awaitStartup(data => peerRequest(agentId, 'streams', data), { ...input, async: true }, {
      current: () => navigationRevision === revision && stillCurrent(),
      notify: message => { if (input.action === 'create') notice(message); },
    }).then(result => { if (input.action === 'create' && errorBox.textContent.startsWith('PI is starting…')) notice(''); return result; });
  };
  const panel = node('section', undefined, 'workspace-screen'); panel.hidden = true;
  const heading = node('header'); const headingText = node('h1', 'New chat');
  const menu = workspaceIconButton('more-vertical', 'Workspace settings', event => globalMenu(event));
  const agentLabel = node('label', 'Agent'); agentLabel.className = 'agent-picker';
  const agentPicker = createSelect({ label: 'Active agent' }); agentLabel.append(agentPicker.element);
  const projectLabel = node('label', 'Project (optional)'); projectLabel.className = 'agent-picker';
  const projectPicker = createSelect({ label: 'Chat project' }); projectLabel.append(projectPicker.element);
  const chatContext = node('p', '', 'workspace-context'); chatContext.hidden = true;
  const headingIdentity = node('div', undefined, 'chat-heading-identity'); const meterSlot = node('div', undefined, 'chat-heading-meter');
  const agentMeta = node('div', undefined, 'agent-header-meta');
  const connectionStatus = node('span', '', 'agent-connection-dot'); connectionStatus.hidden = true;
  connectionStatus.setAttribute('role', 'img'); connectionStatus.tabIndex = 0;
  const lifecycleLabel = node('span', '', 'agent-lifecycle'); lifecycleLabel.hidden = true;
  agentMeta.append(connectionStatus, chatContext, lifecycleLabel);
  headingIdentity.append(headingText, agentMeta, meterSlot);
  // Repaint the header meter but keep the same chat's model button element, so an open picker stays anchored.
  // Every stream frame and poll repaints the header: an unchanged meter (same chat, same usage, same picker) is not built again.
  // The model button always calls the picker of the latest paint (its chat state), also when the meter itself was kept.
  let meterSignature, meterPick;
  function paintMeter(usage, pick, key) {
    meterPick = pick;
    const signature = JSON.stringify([key, usage ?? null, !!pick]);
    if (signature === meterSignature && meterSlot.firstChild) return;
    meterSignature = signature;
    showMeter(usage || pick ? renderContextMeter(usage, pick ? trigger => meterPick?.(trigger) : undefined) : undefined, key);
  }
  function showMeter(nextMeter, key) {
    const anchor = meterSlot.querySelector('[data-model-picker]');
    const nextAnchor = nextMeter?.querySelector('[data-model-picker]');
    if (nextAnchor) nextAnchor.dataset.modelPickerKey = key;
    if (anchor && nextAnchor && anchor.dataset.modelPickerKey === key) {
      anchor.textContent = nextAnchor.textContent;
      const meter = anchor.parentElement;
      while (meter.firstElementChild !== anchor) meter.firstElementChild.remove();
      while (nextMeter.firstElementChild !== nextAnchor) meter.insertBefore(nextMeter.firstElementChild, anchor);
      while (anchor.nextElementSibling) anchor.nextElementSibling.remove();
    } else meterSlot.replaceChildren(...(nextMeter ? [nextMeter] : []));
  }
  // Header writes happen on every refresh of the open chat: only a value that differs is written (an identical write still costs a mutation and style work).
  const write = (target, name, value) => { if (target[name] !== value) target[name] = value; };
  const attribute = (target, name, value) => { if (target.getAttribute(name) !== value) target.setAttribute(name, value); };
  function connection(connected, detail = '') {
    write(connectionStatus, 'hidden', false);
    attribute(connectionStatus, 'data-state', connected ? 'connected' : 'disconnected');
    const label = connected ? 'Agent connected' : 'Agent disconnected · retained history · draft kept; nothing resubmitted';
    attribute(connectionStatus, 'aria-label', label);
    write(connectionStatus, 'title', detail || label);
  }
  function renderAgentLifecycle(value) {
    const presentation = lifecyclePresentation(value);
    setText(lifecycleLabel, presentation.label);
    write(lifecycleLabel, 'title', presentation.detail ?? '');
    write(lifecycleLabel, 'hidden', !presentation.label);
  }
  const myMessages = button('My messages', run(() => showMyMessages())); myMessages.classList.add('my-messages-button'); myMessages.hidden = true;
  myMessages.setAttribute('aria-label', 'My messages: jump to a message I sent'); myMessages.title = 'My messages';
  const headingControls = node('div', undefined, 'chat-heading-controls'); headingControls.append(agentLabel, projectLabel, myMessages, menu);
  const accountMenu = createAccountMenu(message => notice(message)); if (accountMenu) headingControls.append(accountMenu);
  heading.append(headingIdentity, headingControls);
  // The conversation list on the left can be folded away (wide screens; narrow screens have their drawer): a button at the start of the header.
  const sideToggle = button('', () => layout.setSideCollapsed(!layout.sideCollapsed())); sideToggle.classList.add('side-toggle');
  const syncSide = () => {
    const folded = layout.sideCollapsed(); document.body.toggleAttribute('data-side-collapsed', folded);
    sideToggle.setAttribute('aria-expanded', String(!folded)); sideToggle.setAttribute('aria-controls', 'conversation-drawer');
    sideToggle.setAttribute('aria-label', folded ? 'Show the conversation list' : 'Hide the conversation list'); sideToggle.title = sideToggle.getAttribute('aria-label');
    sideToggle.replaceChildren(dockIcon('side')); sideToggle.setAttribute('aria-pressed', String(!folded));
  };
  layout.onChange(syncSide); heading.prepend(sideToggle); syncSide();
  projectPicker.onchange = run(() => selectProject(projectPicker.value || undefined));
  const errorBox = styleAlert(node('p', '', 'workspace-error')); errorBox.setAttribute('role', 'alert'); errorBox.hidden = true;
  // Hints that do not block go away by themselves (and stay while the pointer is on them); a STATUS that ends on its own
  // (connection lost, reload running) is `sticky` and ends when its cause ends.
  const legacyNotice = notice;
  const transient = createTransientNotice({ apply: message => { legacyNotice(message); errorBox.textContent = message; errorBox.hidden = !message; } });
  notice = (message, options) => transient.show(message ?? '', options);
  errorBox.addEventListener('pointerenter', () => transient.hold()); errorBox.addEventListener('pointerleave', () => transient.release());
  errorBox.addEventListener('focusin', () => transient.hold()); errorBox.addEventListener('focusout', () => transient.release());
  const body = node('section', undefined, 'workspace-content');
  const { host: composerHost, composer, input, send, piMode, piStop, attach, files, attachments, replyBar, replyLabel, replyText, replyCancel, speech, speechStatus, voice, voicePanel, voiceIdentity, voiceStatus, voiceFinish, slashList } = createComposer();
  const slashCompletion = mountSlashCompletion({ input, list: slashList, load: ({ agentId, ...target }) => agentId
    ? peerRequest(agentId, 'streams', { action: 'slash-commands', ...target })
    : request(`/api/workspace/slash-commands?${new URLSearchParams(target)}`) });
  const mediaDrafts = createMediaDrafts();
  const sendingDrafts = new Set();
  const sending = () => sendingDrafts.has(activeDraftKey);
  function renderAttachments() {
    attach.hidden = false;
    attachments.replaceChildren();
    for (const item of mediaDrafts.list(activeDraftKey)) {
      const row = node('div', undefined, 'ui-attachment'); row.dataset.draftId = item.id; const image = node('img'); image.src = item.url; image.alt = item.file.name; image.title = item.file.name;
      const remove = button('×', () => { mediaDrafts.remove(activeDraftKey, item.id); renderAttachments(); }); remove.setAttribute('aria-label', `Remove ${item.file.name}`); remove.title = `Remove ${item.file.name}`;
      row.append(image, remove);
      // While a send is in progress the captured image list must not change: no removing (even of images still waiting their turn).
      if (sending()) remove.hidden = true;
      if (uploading.has(item.id)) { row.dataset.uploading = ''; showUploadProgress(row, uploading.get(item.id)); }
      attachments.append(row);
    }
  }
  // Upload progress: shown on the thumbnail while its chunks are sent; the send button says so too.
  const uploading = new Map();
  function showUploadProgress(row, fraction) {
    let bar = row.querySelector('progress'), label = row.querySelector('.pct');
    if (!bar) { bar = node('progress'); bar.max = 1; bar.setAttribute('aria-label', 'Upload progress'); label = node('span', undefined, 'pct'); row.append(label, bar); }
    bar.value = fraction; label.textContent = `${Math.round(fraction * 100)} %`;
  }
  const sendLabel = send.querySelector('span'), defaultSendLabel = sendLabel?.textContent;
  async function uploadDraftImage(item, sendChunk) {
    uploading.set(item.id, 0); renderAttachments(); send.dataset.uploading = ''; const idle = sendLabel?.textContent;
    const update = fraction => {
      uploading.set(item.id, fraction);
      const row = attachments.querySelector(`[data-draft-id="${item.id}"]`); if (row) showUploadProgress(row, fraction);
      if (sendLabel) sendLabel.textContent = `Lade hoch… ${Math.round(fraction * 100)} %`;
    };
    try { return await uploadImageChunks(item.file, sendChunk, update); }
    finally { uploading.delete(item.id); if (!uploading.size) delete send.dataset.uploading; if (sendLabel && idle !== undefined) sendLabel.textContent = idle; renderAttachments(); }
  }
  const addImages = selected => { if (sending()) { notice('A message is being sent; add images afterwards.'); return; } try { mediaDrafts.add(activeDraftKey, selected); renderAttachments(); } catch (error) { notice(error.message); } };
  attach.onclick = () => files.click();
  // New chats use the per-agent browser preference unless overridden for this draft.
  let attempts = new Map();
  try { attempts = new Map(JSON.parse(sessionStorage.getItem('workspace.pending') ?? '[]')); } catch { /* Corrupt browser preferences do not alter domain state. */ }
  // Sending never opens a dialog; the operator can pick a folder beforehand with this button.
  let folderChoice; // { agentId, cwd } for the next new chat with that agent; cwd '' = explicitly the agent's own cwd; undefined = no choice
  const newChatCwd = agentId => folderChoice?.agentId === agentId ? folderChoice.cwd : startFolder(agentId);
  const pickerOptions = agent => ({
    recents: recentFolders(agent.id),
    ...(canCreateDirectory(agent.features) ? { create: (path, name) => peerRequest(agent.id, ...makeDirectoryRequest(path, name)) } : {}),
  });
  const folderDefaults = new Map(); // agent id -> pending or reported default; never infer it from roots
  const folderRetryDelay = new Map();
  const newChatModels = new Map(); // [agent, project, cwd] -> native defaults and catalogue preview
  const newChatModelChoices = new Map(); // [agent, project] -> explicit draft picker state, independent of cwd
  const newChatModelChoiceKey = (agentId, destination) => JSON.stringify([agentId, destination]);
  // In an open chat the same button shows that chat's folder and moves the chat there (`chat-directory-change-v1`):
  // the agent refuses while work runs; afterwards tools, review and the conversation continue in the new folder.
  const openChatFolder = () => {
    if (!remoteSelection) return;
    const agent = agentRoster.find(item => item.id === remoteSelection.agentId);
    if (!agent || !canChangeChatDirectory(agent.features)) return;
    const stream = agentSnapshots.get(agent.id)?.streams?.find(item => item.id === remoteSelection.streamId);
    if (!stream || stream.projectId != null) return;
    return { agent, stream };
  };
  const changeChatFolder = async ({ agent, stream }) => {
    const cwd = await pickDirectory(path => peerRequest(agent.id, ...directoryRequest(agent.features, path)), { ...pickerOptions(agent), title: 'Chat-Ordner wechseln', start: stream.cwd || undefined, useDefault: false });
    if (!cwd || cwd === stream.cwd) return;
    try {
      const changed = await peerRequest(agent.id, ...changeDirectoryRequest(stream.id, cwd));
      if (typeof changed?.cwd === 'string') { stream.cwd = changed.cwd; stream.directories = changed.directories; rememberFolder(agent.id, changed.cwd); }
      notice('');
    } catch (error) { notice(`Ordnerwechsel abgelehnt: ${error?.message ?? error}`); }
    renderFolder();
  };
  const folder = button('📁', async () => {
    const open = openChatFolder();
    if (open) return changeChatFolder(open);
    const agentId = browsingAgent, agent = agentRoster.find(item => item.id === agentId);
    if (!agent || !canChooseDirectory(agent.features)) return;
    const cwd = await pickDirectory(path => peerRequest(agentId, ...directoryRequest(agent.features, path)), {
      ...pickerOptions(agent),
      start: newChatCwd(agentId) || undefined,
      preference: {
        path: startFolder(agentId),
        save(path) {
          const oldCwd = newChatCwd(agentId);
          if (!setStartFolder(agentId, path)) return false;
          rememberFolder(agentId, path);
          if (browsingAgent === agentId && !remoteSelection) {
            updateFolderModels(agentId, oldCwd, newChatCwd(agentId));
            renderTargets(); renderDashboard();
          }
          return true;
        },
      },
    });
    if (cwd === undefined || browsingAgent !== agentId || remoteSelection) return;
    updateFolderModels(agentId, newChatCwd(agentId), cwd);
    rememberFolder(agentId, cwd);
    folderChoice = { agentId, cwd }; renderTargets(); renderDashboard();
  });
  function updateFolderModels(agentId, oldCwd, cwd) {
    // Only native defaults depend on the folder. Re-read them on a revisit if no choice overrides them.
    if (cwd !== oldCwd && !newChatModelChoices.has(newChatModelChoiceKey(agentId, null))) {
      newChatModels.delete(JSON.stringify([agentId, null, cwd]));
    }
  }
  folder.type = 'button'; folder.className = 'ui-folder-choice'; folder.setAttribute('aria-label', 'Choose working directory (optional)');
  composer.querySelector('.bui-composer-caption')?.append(folder);
  // One rule for the visible folder choice and the send path: a new chat whose destination is a project
  // (the chosen one, or an agent's only shared project) runs in that project's folder, never in a chosen one.
  const newChatDestination = () => projectId ?? (peerState?.projects?.length === 1 ? peerState.projects[0].id : null);
  function renderFolder() {
    const open = openChatFolder();
    if (open) {
      folder.hidden = false;
      folder.textContent = open.stream.cwd ? `📁 ${open.stream.cwd}` : '📁 Arbeitsverzeichnis des Agenten';
      folder.title = `Ordner dieses Chats${open.stream.cwd ? `: ${open.stream.cwd}` : ''} (wechseln)`;
      folder.setAttribute('aria-label', 'Change chat folder');
      folder.dataset.chosen = 'true'; folder.dataset.scope = 'chat';
      return;
    }
    delete folder.dataset.scope; folder.setAttribute('aria-label', 'Choose working directory (optional)');
    const agent = !remoteSelection && browsingAgent ? agentRoster.find(item => item.id === browsingAgent) : undefined;
    folder.hidden = !agent || !canChooseDirectory(agent.features) || !!newChatDestination();
    if (folderChoice && folderChoice.agentId !== browsingAgent) folderChoice = undefined;
    // After a reload the choice of an unresolved submission is restored from that persisted attempt, so an
    // unchanged retry is recognised as the same submission (same creation key), never a duplicate chat.
    if (!folderChoice && agent && !newChatDestination()) {
      let pending = attempts.get(`remote:${projectId}:${browsingAgent}:new`)?.cwd;
      if (typeof pending !== 'string') {
        try { pending = JSON.parse(sessionStorage.getItem(`workspace.model-create:${browsingAgent}:`))?.cwd; } catch { /* Ignore corrupt browser state. */ }
      }
      if (typeof pending === 'string') folderChoice = { agentId: browsingAgent, cwd: pending };
    }
    if (agent && !newChatDestination() && canChooseDirectory(agent.features) && !folderDefaults.has(agent.id)) {
      const pendingDefault = {};
      folderDefaults.set(agent.id, pendingDefault);
      void peerRequest(agent.id, ...directoryRequest(agent.features)).then(result => {
        if (folderDefaults.get(agent.id) !== pendingDefault) return;
        folderDefaults.set(agent.id, typeof result?.defaultCwd === 'string' ? result.defaultCwd : '');
        folderRetryDelay.delete(agent.id);
        renderFolder();
      }).catch(() => {
        if (folderDefaults.get(agent.id) !== pendingDefault) return;
        const delay = folderRetryDelay.get(agent.id) ?? 1000;
        folderRetryDelay.set(agent.id, Math.min(delay * 2, 30000));
        setTimeout(() => { if (folderDefaults.get(agent.id) === pendingDefault) { folderDefaults.delete(agent.id); renderFolder(); } }, delay);
      });
    }
    const reportedDefault = agent && folderDefaults.get(agent.id);
    const cwd = agent ? newChatCwd(agent.id) : '';
    const shown = cwd || (typeof reportedDefault === 'string' ? reportedDefault : '');
    folder.textContent = shown ? `📁 ${shown}` : '📁 Arbeitsverzeichnis des Agenten';
    folder.title = shown ? `Ordner: ${shown} (ändern oder Startordner festlegen)` : 'Chatordner wählen oder Startordner festlegen';
    folder.dataset.chosen = String(!!cwd);
  }
  files.onchange = () => { addImages(files.files); files.value = ''; };
  input.addEventListener('paste', event => { const images = [...event.clipboardData.files]; if (images.length) { event.preventDefault(); addImages(images); } });
  composer.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
  composer.addEventListener('drop', event => { if (event.dataTransfer.files.length) { event.preventDefault(); addImages(event.dataTransfer.files); } });
  const drafts = new Map(), acceptedMessages = new Map();
  // Retain presentation-only receipts when a connector can report an exact
  // submission outcome before (or without) a native transcript row. This is
  // deliberately separate from the retry ledger and contains no payload.
  const storedReceipts = new Map();
  try { for (const [key, rows] of JSON.parse(sessionStorage.getItem('workspace.status-receipts') ?? '[]')) storedReceipts.set(key, rows); } catch { /* Optional display cache. */ }
  function cacheStatusReceipts(key, receipts) {
    const rows = receipts.filter(row => row.retainStatus && !row.refused && !row.unconfirmed && row.deliveryStatus).slice(-16)
      .map(({ id, text, mode, sentAt, deliveryStatus, messageId }) => ({ id, text, mode, sentAt, deliveryStatus, messageId, exactIdentity: true, retainStatus: true, keepDraft: true, previousIds: [] }));
    storedReceipts.delete(key);
    if (rows.length) storedReceipts.set(key, rows);
    while (storedReceipts.size > 16) storedReceipts.delete(storedReceipts.keys().next().value);
    try { sessionStorage.setItem('workspace.status-receipts', JSON.stringify([...storedReceipts])); } catch { /* Storage is optional. */ }
  }
  // Bind the empty composer before async workspace discovery can trigger the
  // first render. Otherwise keystrokes during startup have no draft owner.
  let activeDraftKey = JSON.stringify(['new', null]);
  // A new chat has one draft, whichever agent is picked afterwards: text typed before choosing the agent must not vanish.
  const draftKey = () => remoteSelection ? JSON.stringify(['remote', remoteSelection.agentId, remoteSelection.streamId]) : streamId ? JSON.stringify(['local', streamId, projectId ?? null]) : JSON.stringify(['new', projectId ?? null]);
  // The message being answered (Reply): part of the draft of THIS chat, shown as a set-off bar above the field, never as text inside it.
  let reply;
  const renderReply = () => {
    replyBar.hidden = !reply; if (!reply) { replyText.textContent = ''; delete replyBar.dataset.open; return; }
    replyLabel.textContent = reply.role === 'assistant' ? 'Antwort auf den Agenten' : 'Antwort auf deine Nachricht'; replyText.textContent = reply.text;
    replyBar.dataset.role = reply.role;
  };
  replyCancel.onclick = () => { reply = undefined; storeDraft(); renderReply(); input.focus(); };
  replyText.onclick = () => { if (reply) replyBar.dataset.open = replyBar.dataset.open === 'true' ? 'false' : 'true'; };
  const storeDraft = () => { if (activeDraftKey) drafts.set(activeDraftKey, { text: input.value, mode: piMode.value, ...(reply ? { reply } : {}) }); };
  const syncDraft = () => {
    const key = draftKey(); if (key === activeDraftKey) { renderAttachments(); return; }
    voiceConversation.stop(); speechInput.cancel(); storeDraft(); activeDraftKey = key; voiceConversation.refresh();
    const draft = drafts.get(key); input.value = draft?.text ?? ''; piMode.value = draft?.mode ?? 'steer'; reply = draft?.reply; renderReply(); input.disabled = false; renderAttachments();
  };
  let voiceConversation;
  const speechInput = installSpeechInput({ composer, input, send, button: speech, status: speechStatus,
    key: () => activeDraftKey, notice: message => notice(message), canStart: () => !sending() && !voiceConversation?.active });
  voiceConversation = installVoiceConversation({ composer, button: voice, panel: voicePanel, identity: voiceIdentity, status: voiceStatus, finish: voiceFinish,
    selection: () => {
      const s = remoteSelection;
      if (!s?.conversation) return;
      const page = s.conversation, agent = agentRoster.find(agent => agent.id === s.agentId);
      const reason = s.warm || s.detached || page.stale || page.busyUnknown ? 'Verbindung zum Chat wird geprüft.'
        : page.readOnly ? 'Setze diesen Chat zuerst fort.'
        : page.voiceAvailable !== true ? 'Der verbundene Agent-Connector meldet Sprachgespräche noch nicht als verfügbar.' : '';
      return { key: s, agentId: s.agentId, streamId: s.streamId, reason, label: [agent?.name, page.title].filter(Boolean).join(' · ') || 'Sprachgespräch im aktuellen Chat' };
    },
    canStart: () => !sending() && !input.disabled && !speechInput.busy && !remoteSelection?.conversation?.busy && !remoteSelection?.conversation?.dialogs?.length,
    notice, onStop: () => speechInput.repaint(), onStart: () => speechInput.repaint(),
  });
  const voiceControls = new MutationObserver(() => voiceConversation.refresh());
  voiceControls.observe(composer, { attributes: true, attributeFilter: ['data-speech-busy', 'hidden'] });
  voiceControls.observe(input, { attributes: true, attributeFilter: ['disabled'] });
  // Only edits and sends in THIS draft supersede its in-flight receipt.
  const draftVersions = new Map();
  function versionOf(key) {
    if (!draftVersions.has(key)) draftVersions.set(key, { edit: 0, submit: 0 });
    return draftVersions.get(key);
  }
  function edited() { versionOf(activeDraftKey).edit++; storeDraft(); }
  input.addEventListener('input', edited); piMode.addEventListener('change', edited);
  const idleInFlight = new Set();
  const clearSentDraft = (key, text) => {
    if (activeDraftKey === key) storeDraft();
    if (drafts.get(key)?.text.trim() === text) { drafts.delete(key); if (activeDraftKey === key) { input.value = ''; reply = undefined; renderReply(); } }
  };
  // History proof of delivery (see showRemote). Never resends: it only forgets the
  // attempt whose identity matches the message that the agent itself reports.
  function reconcileDelivered(agentId, remoteId, receipt) {
    let changed = false;
    for (const [key, attempt] of attempts) if (attempt.id === receipt.id && (key.endsWith(`:${agentId}:${remoteId}`) || key.includes(`:${agentId}:${remoteId}:idle:`))) { attempts.delete(key); changed = true; }
    const queueKey = JSON.stringify(['backend-chat', agentId, remoteId]);
    if (attempts.get(queueKey)?.id === receipt.id) { attempts.delete(queueKey); changed = true; }
    if (changed) sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
    const draftId = JSON.stringify(['remote', agentId, remoteId]);
    const version = versionOf(draftId);
    const ownsDraft = receipt.submittedRevision === undefined || (version.submit === receipt.submittedRevision && version.edit === receipt.draftRevision);
    if (!receipt.keepDraft && ownsDraft && drafts.get(draftId)?.text.trim() === receipt.text) { drafts.delete(draftId); if (activeDraftKey === draftId) { input.value = ''; send.disabled = sending() || creatingModelChat || !!remoteSelection?.modelPending; } }
    if (/WebUI operation failed|acceptance unknown|retry with the same/i.test(errorBox.textContent)) notice('');
  }
  piStop.onclick = run(async () => {
    // The dashboard's OWN agent (Peter): the same Stop through its own route, never a silent nothing.
    if (!remoteSelection) { if (streamId && controls.canStop('local')) { await controls.stop('local', streamId); render(); } return; }
    await peerRequest(remoteSelection.agentId, ...stopRequest(agentSnapshots.get(remoteSelection.agentId)?.features ?? agentRoster.find(item => item.id === remoteSelection.agentId)?.features, remoteSelection.streamId, remoteSelection.conversation?.controlRef));
    await showRemote(remoteSelection);
  });
  // The chat area: the scrolling history plus, at its right edge, the rail of the messages I sent.
  const chatArea = node('div', undefined, 'workspace-chat-area');
  // The rail shows the sent messages of the WHOLE chat: the agent's outline (all of them, with their place in the chat),
  // plus anything loaded that the outline does not know yet. Agents without an outline fall back to what is loaded.
  const activeHistory = () => {
    const selection = remoteSelection;
    if (selection?.viewport?.element.isConnected && selection.history) {
      const loaded = chronological(selection.history), merged = mergeOutline(selection.outline, loaded);
      return { ...merged, loaded, viewport: selection.viewport, tail: !selection.detached };
    }
    // The snapshot in state.streams carries no messages: the local chat keeps the ones it was drawn with.
    if (localHistory?.viewport.element.isConnected) { const loaded = localHistory.messages ?? []; return { ...loadedOutline(loaded), loaded, viewport: localHistory.viewport }; }
    return undefined;
  };
  // Outline of the whole chat from the agent (feature `timeline-outline-v1`). Agents without it: the rail shows what is loaded.
  function loadOutline(selection) {
    // Only agents that announce it are asked; the others show what is loaded.
    if (selection.outlineLoading || !(agentSnapshots.get(selection.agentId)?.features ?? agentRoster.find(item => item.id === selection.agentId)?.features ?? []).includes('timeline-outline-v1')) return;
    selection.outlineLoading = true;
    peerRequest(selection.agentId, 'messages', { action: 'outline', streamId: selection.streamId })
      .then(outline => { if (outline && Array.isArray(outline.marks)) { selection.outline = outline; selection.outlineAt = Date.now(); } })
      .catch(() => { selection.outlineAt = Date.now(); })
      .finally(() => { selection.outlineLoading = false; if (remoteSelection === selection) rail.refresh(), pinned.refresh(); });
  }
  // Click on a circle: scroll there; if that message is not loaded, load the window around it from the agent first.
  async function jumpToMessage(id) {
    const current = activeHistory(); if (!current) return;
    if (current.viewport.scrollToMessage(id)) return;
    const selection = remoteSelection;
    if (!selection?.viewport) { notice('That message is not loaded any more. Use "Load earlier messages".'); return; }
    try {
      const page = await peerRequest(selection.agentId, 'messages', { action: 'around', streamId: selection.streamId, messageId: id });
      if (remoteSelection !== selection || !Array.isArray(page?.messages)) return;
      selection.history = page.messages; selection.before = page.before ?? undefined; selection.detached = page.newer === true; selection.signature = undefined;
      await showRemote(selection, true);
      if (!selection.viewport.scrollToMessage(id)) notice('That message could not be shown.');
    } catch (error) { notice(error.message); }
  }
  const rail = createTimelineRail({ scroller: body, source: activeHistory, jump: jumpToMessage });
  // The newest message I sent floats at the top of the chat while it is out of view (same source as the rail).
  const pinned = createPinnedMessage({ scroller: body, source: activeHistory, jump: jumpToMessage });
  // Away from the end of the chat a round arrow brings the view to the newest message in one click (an older, detached window first re-reads the newest).
  const toEnd = button('↓', () => { const selection = remoteSelection; if (selection?.detached) return jumpToLatest(selection); activeHistory()?.viewport.scrollToEnd(); showToEnd(); });
  toEnd.className = 'chat-to-end'; toEnd.hidden = true; toEnd.title = 'Scroll to the latest message'; toEnd.setAttribute('aria-label', 'Scroll to the latest message');
  let toEndFrame;
  function showToEnd() {
    toEndFrame = undefined;
    const history = activeHistory();
    const hide = !history || (!remoteSelection?.detached && body.scrollHeight - body.scrollTop - body.clientHeight < 160);
    if (toEnd.hidden !== hide) toEnd.hidden = hide;
  }
  const queueToEnd = () => { if (toEndFrame === undefined) toEndFrame = requestAnimationFrame(showToEnd); };
  body.addEventListener('scroll', queueToEnd, { passive: true });
  new ResizeObserver(queueToEnd).observe(body);
  new MutationObserver(queueToEnd).observe(body, { childList: true });
  chatArea.append(body, rail.element, pinned.element, toEnd);
  // The dashboard of a chat stands NEXT to the chat (wide screens) or above it (narrow ones): the chat column keeps its own composer.
  const split = node('div', undefined, 'workspace-split'), chatColumn = node('div', undefined, 'workspace-chat-column');
  // The agent's work (steps, router and subagent runs) stands to the RIGHT of the chat; it only exists for agents that announce `work-list-v1`.
  const featuresOf = agentId => agentSnapshots.get(agentId)?.features ?? agentRoster.find(item => item.id === agentId)?.features;
  const versionQuery = new URLSearchParams({ capability: "messages", input: JSON.stringify({ action: "runtime-versions" }) });
  const updateAgents = () => agentRoster.filter(agent => agent.id === 'local' || !agent.agentType || agent.agentType === 'hayate').map(agent => ({
    id: agent.id, name: agent.name, revoked: agent.authorizationRevoked === true,
    read: !agent.authorizationRevoked && agent.connected !== false && (agent.id === 'local' ? capabilities['local-runtime-versions-v1'] === 1 || featuresOf(agent.id)?.includes('runtime-versions-v1') : featuresOf(agent.id)?.includes('runtime-versions-v1'))
      ? () => requestUpdates(`/api/workspace/agents/${encodeURIComponent(agent.id)}/read?${versionQuery}`) : undefined,
  }));
  // Due-task settings live where the Work Items plugin runs: on the agent. The shared dashboard has none itself, so the
  // agents that announce `work-items-due-v1` are offered instead (the dialog decides by the dashboard's own answer).
  const openDue = () => openDueSettings({ request, notice, peer: (...args) => peerRequest(...args),
    agents: agentRoster.filter(agent => agent.id !== 'local' && featuresOf(agent.id)?.includes('work-items-due-v1')).map(agent => ({ id: agent.id, name: agent.name })) });
  const controls = createAgentControls({ featuresOf, capabilities: () => capabilities, peerRequest: (...args) => peerRequest(...args), request });
  function inlineWorkHeader(root, title, close) {
    const head = node('header', undefined, 'work-panel-inline-header');
    const back = node('button', 'Back'); back.type = 'button'; back.onclick = close;
    head.append(node('strong', title), back); root.append(head);
  }
  async function sendWorkspaceJob(key, action, args, before) {
    const [agentId, id] = key.split('\u0000');
    const previousIds = new Set(workPanel.state.records.map(record => record.id));
    const text = backgroundJobCommand(action, args);
    if (agentId === 'local' && !unifiedLocal) await sendLocalChatMessage({ id }, text);
    else await sendChatMessage({ agentId, streamId: id }, text);
    workPanel.refresh();
    for (let attempt = 0; attempt < 8; attempt++) {
      if (workPanel.state.key !== key) return 'Chat changed; check the job in its original chat.';
      for (const record of workPanel.state.records) {
        if (!record.backgroundJob || before && before.id !== record.id) continue;
        const result = jobOutcome(action, args, before, record, previousIds);
        if (result) return result;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return 'No state change confirmed yet. Check the job and chat response before retrying.';
  }
  const workPanel = createWorkPanel({
    jobs: {
      supported: key => hasJobs(String(key ?? '').split('\u0000')[0]),
      create: (key, root, close) => {
        inlineWorkHeader(root, 'New background job', close);
        renderJobControls(root, undefined, (action, args) => sendWorkspaceJob(key, action, args));
      },
    },
    crons: {
      supported: key => featuresOf(String(key ?? '').split('\u0000')[0])?.includes('cron-list-v1') === true,
      fetch: key => { const [agentId, id] = key.split('\u0000'); return peerRequest(agentId, 'messages', { action: 'schedule', streamId: id }); },
      detail: (root, key, item, reload, stillCurrent) => {
        const detail = node('section', undefined, 'work-panel-inline');
        detail.append(node('strong', item.name), node('p', [item.schedule, item.scope, item.next && `Next: ${new Date(item.next).toLocaleString()}`].filter(Boolean).join(' · ')));
        if (item.prompt || item.script) detail.append(node('p', item.prompt || item.script));
        const [agentId, id] = key.split('\u0000');
        if (item.name && !/[\r\n]/.test(item.name)) {
          const status = node('p'); status.setAttribute('role', 'status');
          for (const [action, label] of [['run', 'Run now'], item.enabled ? ['pause', 'Pause'] : ['resume', 'Resume']]) {
            const button = node('button', label); button.type = 'button';
            button.onclick = async () => {
              button.disabled = true;
              status.textContent = 'Waiting for the schedule to update…';
              try { const command = `/cron ${action} ${item.name}`;
                if (agentId === 'local' && !unifiedLocal) await sendLocalChatMessage({ id }, command);
                else await sendChatMessage({ agentId, streamId: id }, command);
                const prior = new Set((item.occurrences ?? []).map(run => run.id));
                let result = 'No change confirmed yet. Check the chat response before retrying.';
                for (let attempt = 0; attempt < 8 && stillCurrent(); attempt++) {
                  const view = await peerRequest(agentId, 'messages', { action: 'schedule', streamId: id });
                  const updated = view.jobs?.find(job => job.name === item.name);
                  const occurrence = updated?.occurrences?.find(run => !prior.has(run.id));
                  if (action === 'run' && occurrence) { result = `New occurrence: ${occurrence.state}.`; break; }
                  if (action !== 'run' && updated && updated.enabled !== item.enabled && updated.enabled === (action === 'resume')) {
                    result = updated.enabled ? 'Schedule resumed.' : 'Schedule paused.';
                    break;
                  }
                  await new Promise(resolve => setTimeout(resolve, 750));
                }
                if (stillCurrent()) await reload(result);
              } catch (error) { if (stillCurrent()) await reload(error.message); }
              finally { button.disabled = false; }
            };
            detail.append(button);
          }
          detail.append(status);
        }
        root.append(detail);
      },
    },
    onChange: () => syncDock(),
    layout: { get: key => layout.panelCollapsed(key), set: (key, flag) => layout.setPanelCollapsed(key, flag) },
    // The agent's OWN dashboard (agent id `local`) announces its work routes in the capabilities of its dashboard API; a relayed agent announces `work-list-v1`.
    supported: key => { const [agentId] = String(key ?? '').split('\u0000'); return agentId === 'local' && !unifiedLocal ? capabilities['local-work-v1'] === 1 : (agentSnapshots.get(agentId)?.features ?? agentRoster.find(item => item.id === agentId)?.features ?? []).includes(WORK_FEATURE); },
    fetchWork: key => { const [agentId, id] = key.split('\u0000'); return agentId === 'local' && !unifiedLocal ? request(`/api/workspace/streams/${encodeURIComponent(id)}/work`) : peerRequest(agentId, 'messages', { action: 'work', streamId: id }); },
    // Start / Stop of one operator order (neutral feature `order-control-v1`): the agent sends its own `/orders start|stop` as the operator.
    canControlOrders: key => controls.canControlOrders(String(key ?? '').split('\u0000')[0]),
    // Stop of the running turn from its card: the same request as the composer's Stop, for every agent that can stop turns.
    canStopTurn: key => controls.canStop(String(key ?? '').split('\u0000')[0]),
    stopTurn: async key => { const [agentId, id] = key.split('\u0000'); await controls.stop(agentId, id); },
    controlOrder: (key, orderId, op) => { const [agentId, id] = key.split('\u0000'); return controls.controlOrder(agentId, id, orderId, op); },
    confirmOrder: (record, action) => confirmAction({ title: 'Close order', message: ORDER_ASK[action], confirmLabel: 'Close order', destructive: true }),
    // A click on a run opens everything the narrow column leaves out; every poll refreshes it while it is open.
    showDetail: (record, closed, root) => {
      const [agentId, chatId] = String(workPanel.state.key ?? '').split('\u0000');
      const features = agentSnapshots.get(agentId)?.features ?? agentRoster.find(item => item.id === agentId)?.features ?? [];
      const options = agentId === 'local' && !unifiedLocal
        ? (capabilities['local-work-step-v1'] === 1 ? { loadStep: (run, step) => request(`/api/workspace/streams/${encodeURIComponent(chatId)}/work-step?${new URLSearchParams({ run: run.id, call: step.id })}`) } : {})
        : features.includes('work-step-v1') ? { loadStep: (run, step) => peerRequest(agentId, 'messages', { action: 'work-step', streamId: chatId, runId: run.id, callId: step.id }) } : {};
      const job = record.backgroundJob === true, key = workPanel.state.key;
      let detailRoot, actionRoot, controlStatus, controlSignature;
      const update = next => {
        renderWorkDetail(detailRoot, next, options);
        if (!job) return;
        const signature = JSON.stringify([next?.state, next?.jobState, next?.questions]);
        if (signature === controlSignature) return;
        controlSignature = signature;
        actionRoot.replaceChildren();
        if (['open', 'active'].includes(next?.state) && !['ended', 'finished', 'stopped'].includes(next.jobState) && hasJobs(agentId)) {
          renderJobControls(actionRoot, next, async (action, args) => {
            controlStatus.textContent = 'Waiting for the job state to change…';
            try {
              const result = await sendWorkspaceJob(key, action, { ...args, jobId: next.jobId ?? next.orderId }, next);
              controlStatus.textContent = result;
              return '';
            } catch (error) { controlStatus.textContent = error.message; return ''; }
          });
        }
      };
      inlineWorkHeader(root, job ? 'Job details' : 'Run details', closed);
      detailRoot = node('div'); actionRoot = node('div'); controlStatus = node('div');
      if (job) controlStatus.setAttribute('role', 'status');
      root.append(detailRoot, actionRoot, controlStatus); update(record);
      return { update };
    },
  });
  // A saved PI session is continued with one button (its composer is locked until a PI process has it open).
  const resumeBar = createResumeBar({ resume: async ({ agentId, streamId: saved }) => {
    const live = await peerRequest(agentId, 'streams', { action: 'resume', streamId: saved, acknowledged: true });
    if (live?.refused) throw Error(RESUME_REFUSALS[live.refused] ?? RESUME_REFUSALS.default);
    await showAgentStreams(agentId); await selectRemote(agentId, live.id);
  } });
  const outboxStatus = node('p', '', 'workspace-context workspace-chat-outbox-status');
  outboxStatus.hidden = true; outboxStatus.setAttribute('role', 'status');
  chatColumn.append(chatArea, resumeBar.element, outboxStatus, composerHost); split.append(stage.element, chatColumn, workPanel.element, dock.element);
  // The symbols at the right edge: what can be switched on or off for THIS chat. Nothing to switch = no dock, and a switched-off panel takes no room.
  syncDock = () => {
    const shown = stage.state, work = workPanel.state, items = [];
    // A dashboard, the chat (>= 340 px) and the Agents panel do not fit side by side below ~1300 px: there the panel starts folded (once per chat; its symbol stays).
    if (shown.versions && !shown.collapsed && !work.hidden && !work.collapsed && matchMedia('(min-width: 1000px) and (max-width: 1299px)').matches && autoFolded !== work.key) { autoFolded = work.key; if (workPanel.foldByDefault()) return; }
    const [agentId] = String(work.key ?? '').split('\u0000');
    if (shown.versions) {
      items.push({ id: 'dashboard', icon: 'dashboard', pressed: !shown.collapsed, label: shown.collapsed ? 'Show the dashboard' : 'Hide the dashboard', onClick: () => stage.setCollapsed(!shown.collapsed) });
      if (!shown.collapsed) items.push({ id: 'chat', icon: 'chat', pressed: !shown.chatHidden, label: shown.chatHidden ? 'Show the chat' : 'Hide the chat', onClick: () => stage.toggleChat() });
    }
    if (!work.hidden) {
      const state = work.status === 'stale' ? 'no answer' : work.summary;
      // The panel's views are switched here, in the dock: Agents (with the panel's on/off), Jobs and Crons. A click on the view that is shown folds the panel.
      const shownView = work.collapsed ? undefined : work.view;
      items.push({ id: 'agents', icon: 'agents', pressed: shownView === 'agents', status: work.status, label: `${shownView === 'agents' ? 'Hide' : 'Show'} the Agents panel${state ? ` (${state})` : ''}`, onClick: () => shownView === 'agents' ? workPanel.setCollapsed(true) : workPanel.showView('agents') });
      if (work.views.includes('jobs')) items.push({ id: 'jobs', icon: 'jobs', pressed: shownView === 'jobs', label: shownView === 'jobs' ? 'Hide Jobs' : 'Show Jobs', onClick: () => shownView === 'jobs' ? workPanel.setCollapsed(true) : workPanel.showView('jobs') });
      if (work.views.includes('crons')) items.push({ id: 'crons', icon: 'crons', pressed: shownView === 'crons', label: shownView === 'crons' ? 'Hide Crons' : 'Show Crons', onClick: () => shownView === 'crons' ? workPanel.setCollapsed(true) : workPanel.showView('crons') });
      if (work.finished) items.push({ id: 'runs', icon: 'runs', label: `Finished runs (${work.finished})`, onClick: () => workPanel.showFinished() });
    }
    // Due-task settings of the Work Items plugin: always in the dock, so the form is one click away (the dialog itself reports a missing or outdated plugin).
    items.push({ id: 'due-tasks', icon: 'tasks', label: 'Fällige Aufgaben / Due tasks', onClick: () => openDue() });
    dock.set(items);
  };
  syncDock();
  panel.append(heading, errorBox, split);
  const legacyMain = document.querySelector('main'); legacyMain.after(panel);
  setupMobileNavigation([heading, legacyMain.querySelector('header')]);
  const tree = node('nav', undefined, 'workspace-tree'); tree.hidden = true; tree.setAttribute('aria-label', 'Projects and streams'); $('chats').after(tree);
  async function showWorkspace(value) {
    visible = value; legacyMain.hidden = visible; panel.hidden = !visible; tree.hidden = !visible; $('chats').hidden = visible;
    if (visible) { await refresh(); beginEvents(); }
    else { events?.close(); clearTimeout(eventsRetry); clearTimeout(interruptedTimer); interruptedTimer = undefined; agentPicker.value = 'local'; }
  }
  $('new').textContent = '＋ New chat';
  $('new').onclick = run(async () => { management = false; navigationRevision++; newChatModels.clear(); newChatModelChoices.clear(); folderDefaults.clear(); folderChoice = undefined; streamId = undefined; clearRemote(); projectId = undefined; browsingAgent = ownAgentId; peerState = agentSnapshots.get(ownAgentId); navigation.show({ kind: 'home' }); renderTree(); renderTargets(); renderDashboard(); beginEvents(); input.focus(); });
  $('search').oninput = () => renderTree();
  // Hash navigation: the address names the selection; back/forward/reload restore it.
  const navigation = createNavigation({ open: async route => {
    if (route.kind === 'home') { $('new').onclick(); return; }
    if (!unifiedLocal && route.kind === 'chat' && route.agent === 'local') { if (state.streams.some(stream => stream.id === route.id)) await selectStream(route.id); else $('new').onclick(); return; }
    if (route.kind === 'chat') { if (!agentRoster.some(agent => agent.id === route.agent)) return; browsingAgent = route.agent; peerState = agentSnapshots.get(route.agent); await selectRemote(route.agent, route.id); return; }
    if (route.kind === 'agent') { if (agentPicker.value === route.agent && browsingAgent === route.agent) return; if (![...agentPicker.options].some(option => option.value === route.agent)) return; agentPicker.value = route.agent; await agentPicker.onchange(); return; }
    if (route.kind === 'project') {
      if (!unifiedLocal && route.agent === 'local') { browsingAgent = undefined; peerState = undefined; agentPicker.value = 'local'; if (!state.projects.some(project => project.id === route.id)) { $('new').onclick(); return; } }
      else { if (!agentRoster.some(agent => agent.id === route.agent)) return; browsingAgent = route.agent; peerState = agentSnapshots.get(route.agent); }
      await selectProject(route.id);
    }
  } });
  let rediscoverTimer, restoreRevision, rosterGeneration = 0;
  const rosterRequest = workspace.agents;
  let rosterReady = false, rosterRefresh, rosterDirty = false, rosterRetryTimer;
  let rosterRetryDelay = 1000;
  function invalidateRoster() {
    if (capabilities['agent-hub'] !== 1) return;
    rosterDirty = true;
    if (!rosterReady || rosterRefresh) return;
    clearTimeout(rosterRetryTimer);
    rosterRefresh = (async () => {
      do {
        rosterDirty = false;
        if (await refreshAgents(undefined, 5000, true)) rosterRetryDelay = 1000;
        else if (!rosterDirty) {
          rosterRetryTimer = setTimeout(invalidateRoster, rosterRetryDelay);
          rosterRetryDelay = Math.min(rosterRetryDelay * 2, 30000);
        }
      } while (rosterDirty);
    })().finally(() => { rosterRefresh = undefined; if (rosterDirty) invalidateRoster(); });
    void rosterRefresh.catch(() => {});
  }
  function askAgainLater(generation, retry, delay) {
    clearTimeout(rediscoverTimer);
    rediscoverTimer = setTimeout(() => {
      if (generation !== rosterGeneration) return;
      if (document.hidden) askAgainLater(generation, retry, delay);
      else void retry().catch(() => {});
    }, delay);
  }
  async function discoverRoster(agents, generation, delay = 5000) {
    // Two reads per peer. Leave HTTP/1.1 connections for selected chat and send.
    for (const agent of agents) {
      if (generation !== rosterGeneration) return;
      const before = agentSnapshots.get(agent.id);
      let snapshot;
      try { snapshot = keepKnown(before, await discoverAgent((capability, input) => peerRequest(agent.id, capability, input))); }
      catch { snapshot = failedSnapshot(before); }
      if (generation !== rosterGeneration) return;
      // A live selection may have installed a newer list while discovery was in flight.
      const current = agentSnapshots.get(agent.id);
      if (current !== before) snapshot = { ...snapshot, ...current };
      agent.features = snapshot.features ?? agent.features ?? [];
      agentSnapshots.set(agent.id, snapshot);
      if (browsingAgent === agent.id && !remoteSelection) { peerState = snapshot; renderTargets(); renderDashboard(); }
      // The open chat's folder button needs this agent's features and list; discovery may finish after the chat was drawn.
      if (remoteSelection?.agentId === agent.id) { workPanel.open(`${agent.id}\u0000${remoteSelection.streamId}`); renderFolder(); }
      renderTree();
    }
    if (generation !== rosterGeneration) return;
    const missing = agents.filter(agent => { const snapshot = agentSnapshots.get(agent.id); return snapshot?.unavailable || snapshot?.incomplete; });
    if (missing.length) askAgainLater(generation, () => discoverRoster(missing, generation, Math.min(delay * 2, 60000)), delay);
  }
  let rosterRead = 0, lastRoster;
  async function refreshAgents(load = rosterRequest(), delay = 5000, live = false) {
    const read = ++rosterRead;
    let roster;
    try { roster = await load; }
    catch {
      if (read === rosterRead && !live) askAgainLater(rosterGeneration, () => refreshAgents(rosterRequest(), Math.min(delay * 2, 60000)), delay);
      return false;
    }
    if (read !== rosterRead) return false;
    const signature = JSON.stringify(roster);
    if (live && signature === lastRoster) return true;
    lastRoster = signature;
    const generation = ++rosterGeneration;
    clearTimeout(rediscoverTimer);
    agentRoster = [...(unifiedLocal ? [{ id: 'local', name: state.agent }] : []), ...roster].map(agent => ({ ...agent, durableChat: agent.features?.includes('durable-chat-v1') === true, features: agentSnapshots.get(agent.id)?.features ?? agent.features }));
    agentPicker.setOptions([...(unifiedLocal ? [] : [{ value: 'local', label: capabilities['local-agent'] === false ? 'Choose an agent' : state.agent, disabled: capabilities['local-agent'] === false }]), ...agentRoster.map(agent => ({ value: agent.id, label: agent.name }))]);
    agentPicker.value = browsingAgent ?? 'local';
    // Paint the roster now. A slow or offline peer must not delay the sidebar or deep-link navigation.
    renderTree();
    if (remoteSelection) { renderTargets(); refreshOutbox(); }
    if (restoreRevision !== undefined) { const pending = restoreRevision; restoreRevision = undefined; if (pending === navigationRevision) void run(() => navigation.restore())(); }
    const versionHistory = capabilities['runtime-version-history-v1'] === 1;
    updates?.setAgents(updateAgents, versionHistory);
    void discoverRoster(agentRoster.filter(agent => agent.connected !== false), generation).then(() => { if (generation === rosterGeneration) updates?.setAgents(updateAgents, versionHistory); }).catch(() => {});
    scheduleWorkItemsSync(5000);
    return true;
  }
  // Central Work Items of this WebUI (work-items-central.js): connect agents and push assignments, once a minute.
  let workItemsTimer, workItemsAvailable = true;

  const workItemsChat = async (agentId, { title, text, key, assignment }) => {
    const stream = await startupRequest(agentId, { action: 'create', projectId: null, title, idempotencyKey: await stableUuid(key, 'chat') });
    const messageId=await stableUuid(key,'message');
    await peerRequest(agentId, 'messages', { action: 'send', streamId: stream.id, id: messageId, text, ...(assignment?{assignment}:{}) });
    return {streamId:stream.id,messageId};
  };
  function scheduleWorkItemsSync(delay = 60000) {
    if (!workItemsAvailable) return;
    clearTimeout(workItemsTimer);
    workItemsTimer = setTimeout(async () => {
      try {
        const result = await syncCentralWorkItems({ request, openChat: workItemsChat, featuresOf,
          connect: (agentId, input) => peerRequest(agentId, 'messages', input) });
        if (!result.available) { workItemsAvailable = false; return; }
        await loadAssignments();
      } catch { /* the next run retries */ }
      scheduleWorkItemsSync();
    }, delay);
  }
  agentPicker.onchange = run(async () => {
    management = false; navigationRevision++;
    const id = agentPicker.value;
    peerState = undefined; projectId = undefined; streamId = undefined;
    if (id === 'local' && !unifiedLocal) { browsingAgent = undefined; clearRemote(); navigation.show({ kind: 'home' }); render(); beginEvents(); return; }
    browsingAgent = id; clearRemote(); streamId = undefined; projectId = undefined; navigation.show({ kind: 'agent', agent: id });
    // A new chat is ready to type into at once; the agent's conversations fill the sidebar when they arrive.
    peerState = agentSnapshots.get(id); renderTree(); renderTargets(); renderDashboard();
    // No error text for a slow answer: the conversations are asked for again until they arrive (or the user goes elsewhere).
    const revision = navigationRevision;
    for (let delay = 1000; revision === navigationRevision; delay = Math.min(delay * 2, 8000)) {
      try { await showAgentStreams(id); return; } catch { await new Promise(resolve => setTimeout(resolve, delay)); }
    }
  });
  // A relay roster announces connectivity, not chat capabilities. A foreground
  // send joins a pending streams read without waiting for unrelated projects.
  async function ensureChatFeatures(id, current) {
    const agent = agentRoster.find(item => item.id === id);
    if (!agent || agent.connected === false) throw Error('The agent is offline. Nothing was sent.');
    if (agent.features?.includes('idempotent-stream-create')) return true;
    const checking = 'Checking agent connection…';
    let cancel;
    const cancelled = new Promise(resolve => { cancel = () => resolve(null); });
    const stop = button('Cancel send', cancel);
    notice(checking, { sticky: true });
    errorBox.append(' ', stop);
    try {
      const snapshot = await Promise.race([peerRequest(id, 'streams', { action: 'list' }), cancelled]);
      if (!snapshot || !current()) return false;
      const live = agentRoster.find(item => item.id === id);
      if (!live || live.connected === false || live.authorizationRevoked || !snapshot?.features?.length) throw Error();
      live.features = snapshot.features;
      const previous = agentSnapshots.get(id);
      peerState = mergeSnapshot(previous, snapshot);
      agentSnapshots.set(id, peerState);
      if (!live.features.includes('standalone-chats') && !projectId && !peerState.projects.length) {
        return await Promise.race([showAgentStreams(id).then(() => true), cancelled.then(() => false)]);
      }
      return true;
    } catch {
      if (current()) throw Error(`${agent.name} is not reachable right now. Nothing was sent.`);
    } finally { if (stop.parentNode === errorBox) notice(''); }
  }
  async function showAgentStreams(id) {
    const revision = navigationRevision;
    const agent = agentRoster.find(agent => agent.id === id);
    const [snapshot, projects] = await Promise.all([peerRequest(id, 'streams', { action: 'list' }), peerRequest(id, 'projects', { action: 'list' })]);
    if (revision !== navigationRevision) return;
    if (agent) agent.features = keepKnown(agentSnapshots.get(id) ?? { features: agent.features }, snapshot).features ?? [];
    const projection = { ...snapshot, ...(agent ? { features: agent.features } : {}), projects: projects.projects ?? [] };
    agentSnapshots.set(id, projection);
    if (browsingAgent === id) peerState = projection;
    renderTree(); renderTargets();
    if (browsingAgent === id && !remoteSelection) renderDashboard();
  }
  async function refresh() { state = await workspace.state(); if (unifiedLocal && !remoteSelection && !browsingAgent) { browsingAgent = ownAgentId; peerState = agentSnapshots.get(ownAgentId); } render(); }
  async function change(kind, id, patch) { await request(`/api/workspace/${kind}/${id}`, patch); await refresh(); }
  // Archive / remove of a chat ENDS it: whatever the agent is doing in it is stopped first, no refusal and no waiting. A stop that fails (nothing
  // running, an agent without turn control) never keeps the chat from being archived or removed.
  async function stopBeforeLeaving(agentId, id) { try { if (controls.canStop(agentId)) await controls.stop(agentId, id); } catch { /* nothing to stop */ } }
  let eventsRetry, eventsDelay = 1000, interruptedTimer; const INTERRUPTED_AFTER_MS = 10000;
  function beginEvents() {
    events?.close(); clearTimeout(eventsRetry);
    const current = events = new EventSource(`/api/workspace/events${streamId ? `?stream=${encodeURIComponent(streamId)}` : ''}`);
    const interrupted = 'Workspace connection interrupted; reconnecting without resubmitting work.';
    const recovered = () => {
      eventsDelay = 1000; clearTimeout(interruptedTimer); interruptedTimer = undefined;
      if (events === current && errorBox.textContent === interrupted) notice('');
    };
    current.onopen = recovered;
    current.onmessage = event => {
      if (events !== current) return;
      recovered();
      const next = JSON.parse(event.data); state = next;
      if (unifiedLocal) {
        const previous = agentSnapshots.get('local');
        agentSnapshots.set('local', mergeSnapshot(previous, next));
        if (browsingAgent === 'local') peerState = agentSnapshots.get('local');
        if (remoteSelection?.agentId === 'local') void showRemote(remoteSelection).catch(error => notice(error.message));
      }
      renderTree(); if (management) return; renderTargets();
      if (remoteSelection || browsingAgent) return;
      if (streamId && next.conversation?.id === streamId) renderConversation(next.conversation);
      else if (!streamId) renderDashboard();
    };
    // A browser reconnects by itself only after a stream that ended. An ANSWER it refuses (502/503 while the dashboard restarts,
    // 401, a proxy page) closes the EventSource for good (readyState CLOSED) and the notice would stay forever although everything
    // else works. So connect again ourselves, with growing pauses; the notice goes when the stream is back.
    // A short gap (a slow or flapping mobile connection) is not shown: the notice appears only when the stream stays away.
    current.onerror = () => {
      if (!visible || events !== current) return;
      // One timer for the whole outage: every failed attempt used to start it again, so a long outage never showed the notice.
      interruptedTimer ??= setTimeout(() => { interruptedTimer = undefined; if (visible) notice(interrupted, { sticky: true }); }, INTERRUPTED_AFTER_MS);
      if (current.readyState === EventSource.CLOSED) { clearTimeout(eventsRetry); eventsRetry = setTimeout(() => { if (visible && events === current) beginEvents(); }, eventsDelay); eventsDelay = Math.min(eventsDelay * 2, 15000); }
    };
  }
  let treeSignature;
  let treeRevealed = false;
  // Which chats rest right now (changes with time alone): part of the sidebar signature, re-checked once a minute.
  const dormantMark = () => [['local', state], ...agentSnapshots].map(([id, source]) => [id, splitDormant(source?.streams ?? [], dormantHours(preferences.value, id)).dormant.map(item => item.id)]);
  setInterval(() => { if (!document.hidden) renderTree(); }, 60000);
  function renderTree() {
    if (drag) { redrawAfterDrag = true; return; }
    const signature = JSON.stringify({ state: sidebarState(state), hiddenAgents: [...hiddenAgents], pinned: pinnedKeys(), chatOrder: [preferences.value.sort, preferences.value.order, preferences.value.dormant], dormantNow: dormantMark(), agents: agentRoster.map(({ id, name, features, connected }) => ({ id, name, features, connected })), order: agentOrder(), snapshots: [...agentSnapshots].map(([id, source]) => [id, sidebarState(source)]), query: $('search').value, projectId, streamId, remoteSelection: remoteSelection && { agentId: remoteSelection.agentId, streamId: remoteSelection.streamId }, browsingAgent });
    if (signature === treeSignature) return;
    treeSignature = signature;
    const scrollTop = tree.scrollTop, scrollLeft = tree.scrollLeft;
    const fragment = document.createDocumentFragment();
    if (capabilities['project-creation'] !== false) fragment.append(withClass(button('＋ New project', () => unifiedLocal ? remoteProjectDialog('local') : projectDialog()), actionRowClass));
    if (capabilities['agent-hub'] === 1) fragment.append(withClass(button('Agents', agentsDialog), actionRowClass));
    if (hiddenAgents.size) fragment.append(withClass(button('Hidden items…', () => dialog('Sidebar visibility', d => {
      const agents = [...(!unifiedLocal && capabilities['local-agent'] !== false ? [{ id: 'local', name: state.agent }] : []), ...agentRoster];
      const sourceOf = id => id === 'local' ? state : agentSnapshots.get(id);
      for (const key of [...hiddenAgents]) {
        const [kind, owner, ...rest] = key.split(':'), id = rest.join(':');
        if (!['project', 'chat'].includes(kind) || !id) { const agent = agents.find(item => item.id === key); if (agent) d.append(button(`Show agent ${agent.name}`, () => { setAgentHidden(key, false); d.close(); })); continue; }
        const source = sourceOf(owner), item = (kind === 'chat' ? source?.streams : source?.projects)?.find(entry => entry.id === id);
        d.append(button(`Show ${kind} ${item?.title ?? id}`, () => { setAgentHidden(key, false); d.close(); }));
      }
    })), actionRowClass));
    const groups = [
      ...(!unifiedLocal && capabilities['local-agent'] !== false && !hiddenAgents.has('local') ? [{ id: 'local', build: () => renderAgentTree(state, undefined, state.agent) }] : []),
      ...agentRoster.filter(agent => !hiddenAgents.has(agent.id)).map(agent => ({ id: agent.id, build: () => renderAgentTree(agentSnapshots.get(agent.id) ?? { projects: [], streams: [] }, agent.id, agent.name, agent.connected) })),
    ];
    const saved = agentOrder(), rank = id => { const at = saved.indexOf(id); return at < 0 ? saved.length : at; };
    groups.sort((a, b) => rank(a.id) - rank(b.id));
    for (const group of groups) fragment.append(group.build());
    tree.replaceChildren(fragment);
    tree.scrollTop = scrollTop; tree.scrollLeft = scrollLeft;
    // First paint after a reload / #/chat/... address: bring the open chat into view.
    if (!treeRevealed) {
      const current = tree.querySelector('[aria-current="true"]');
      if (current) {
        treeRevealed = true;
        // The scroller is the tree on desktop and the whole sidebar in the mobile drawer.
        const scroller = [tree, tree.closest('aside')].find(element => element && element.scrollHeight > element.clientHeight + 1) ?? tree;
        const box = scroller.getBoundingClientRect(), row = current.getBoundingClientRect();
        if (row.top < box.top || row.bottom > box.bottom) scroller.scrollTop += row.top - box.top - (box.height - row.height) / 2;
      }
    }
  }
  function hasJobs(agentId) {
    return canBackgroundJobs(agentId, capabilities, featuresOf(agentId));
  }
  function canOpenWorkList(agentId) {
    return controls.canListExternalOrders(agentId) || controls.canListAgentOsTasks(agentId);
  }
  function workListLabel() { return 'Tasks'; }

  function openOrders(agentId, name) {
    const content = openWorkspaceDialog(`${workListLabel(agentId)} · ${name}`, root => { root.classList.add('orders-view'); });
    const expanded = new Map(), notes = new Map();
    let drawing, queued = false;
    const draw = (force = false) => {
      if (!content.open) return;
      if (drawing) { queued ||= force; return drawing; }
      drawing = (async () => {
        const [normal, mcp, agentos] = await Promise.allSettled([
          undefined,
          controls.canListExternalOrders(agentId) ? controls.listExternalOrders(agentId) : undefined,
          controls.canListAgentOsTasks(agentId) ? controls.listAgentOsTasks(agentId) : undefined,
        ]);
        if (!content.open) return;
        const focused = document.activeElement;
        if (content.contains(focused) && !force) return; // Do not steal focus while using the list.
        renderOrders(content, mergeOrderSources(normal, mcp, agentos), {
          notes, expanded,
          jobStreams: agentId === 'local' && capabilities['local-agent-protocol-v1'] !== 1 ? state?.streams ?? [] : agentSnapshots.get(agentId)?.streams ?? [],
          jobCommand: hasJobs(agentId) ? (order, action, value, questionId) => {
            const text = backgroundJobCommand(action, { jobId: order.orderId, questionId, value });
            return agentId === 'local' && capabilities['local-agent-protocol-v1'] !== 1
              ? sendLocalChatMessage({ id: order.streamId }, text)
              : sendChatMessage({ agentId, streamId: order.streamId }, text);
          } : undefined,
          detail: id => controls.externalOrder(agentId, id),
          releaseLegacy: (id, summary) => controls.releaseLegacyExternalResult(agentId, id, summary),
          control: (order, op) => order.origin === 'mcp' ? controls.stopExternalOrder(agentId, order.orderId) : controls.controlOrder(agentId, order.streamId, order.orderId, op),
          confirm: (order, action) => order.origin === 'mcp' ? confirmAction({ title: 'Stop order', message: 'Cancel this order on the agent?', confirmLabel: 'Stop order', destructive: true }) : confirmAction({ title: 'Close order', message: ORDER_ASK[action], confirmLabel: 'Close order', destructive: true }),
          openChat: order => { content.close(); void selectRemote(agentId, order.streamId); },
          refresh: () => draw(true),
        });
      })().finally(() => { drawing = undefined; if (queued) { queued = false; void draw(true); } });
      return drawing;
    };
    void draw();
    const timer = setInterval(() => { if (!content.open) clearInterval(timer); else if (!document.hidden) void draw(); }, 5000);
  }
  function hermesMcpServerDialog(agentId, name) {
    openWorkspaceDialog(`MCP server · ${name}`, root => {
      root.classList.add('mcp-oauth-dialog');
      const status = node('p', 'Loading server status…'); status.setAttribute('role', 'status');
      const link = node('a', 'Open one-time account setup');
      link.target = '_blank'; link.rel = 'noopener noreferrer'; link.hidden = true;
      let enabled;
      const load = async operation => {
        toggle.disabled = setup.disabled = refresh.disabled = true;
        link.hidden = true; link.removeAttribute('href');
        status.textContent = 'Contacting this Hermes agent…';
        try {
          const result = await controls.hermesMcpServer(agentId, operation);
          if (operation === 'setup') {
            const url = new URL(result.url);
            if (!(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || url.username || url.password || url.hash || url.pathname !== '/hayate-oauth/account' || !/^\?ticket=[A-Za-z0-9_-]{43}$/.test(url.search)) throw Error('Invalid account setup link.');
            link.href = url.href; link.hidden = false;
            status.textContent = 'This link expires in five minutes. Enter credentials only on the gateway page.';
          } else {
            enabled = result.enabled === true;
            toggle.textContent = enabled ? 'Disable MCP server' : 'Enable MCP server';
            status.textContent = enabled ? 'MCP server is enabled.' : 'MCP server is disabled.';
            setup.hidden = result.accountSetup !== true;
          }
          toggle.disabled = setup.disabled = false;
        } catch (error) { status.textContent = error.message || 'MCP server control is unavailable.'; }
        finally { refresh.disabled = false; }
      };
      const toggle = button('Enable MCP server', () => load(enabled ? 'disable' : 'enable'));
      const setup = button('Prepare account setup', () => load('setup')); setup.hidden = true;
      const refresh = button('Refresh status', () => load('status'));
      root.append(status, toggle, setup, refresh, link);
      void load('status');
    });
  }
  // Maximum wait for an idle moment before an automatic update restart (host-validated, 0..3600 s; empty = default).
  function updateRestartDialog(agentId, name) {
    openWorkspaceDialog(`Update restart · ${name}`, root => {
      root.classList.add('mcp-oauth-dialog');
      const status = node('p', 'Loading…'); status.setAttribute('role', 'status');
      const label = node('label', 'Maximum wait for an idle moment (seconds, 0–3600; empty = default)');
      const input = document.createElement('input'); input.type = 'number'; input.min = '0'; input.max = '3600'; input.step = '1'; input.inputMode = 'numeric';
      label.append(input);
      const show = result => {
        input.value = String(result.updateIdleWaitSeconds);
        status.textContent = `An installed update restarts once no turn is running, at the latest after ${result.updateIdleWaitSeconds} s (${result.source}).${result.restartPending ? ' An update is waiting now.' : ''}`;
      };
      const run = async payload => {
        save.disabled = reset.disabled = true;
        try { show(await controls.agentSettings(agentId, payload)); }
        catch (error) { status.textContent = error.message || 'Agent settings are unavailable.'; }
        finally { save.disabled = reset.disabled = false; }
      };
      const save = button('Save', () => {
        const raw = input.value.trim(), seconds = Number(raw);
        if (raw === '') return run({ operation: 'set', updateIdleWaitSeconds: null });
        if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) { status.textContent = 'Enter whole seconds from 0 to 3600.'; return; }
        return run({ operation: 'set', updateIdleWaitSeconds: seconds });
      });
      const reset = button('Reset to default', () => run({ operation: 'set', updateIdleWaitSeconds: null }));
      root.append(status, label, save, reset);
      void run({ operation: 'get' });
    });
  }
  function mcpToolAccessDialog(agentId, name) {
    openWorkspaceDialog(`MCP tool access · ${name}`, root => {
      root.classList.add('mcp-oauth-dialog');
      const message = node('p', 'Loading identities…'); message.setAttribute('role', 'status'); root.append(message);
      void controls.listExternalIdentities(agentId).then(({ identities }) => {
        if (!identities?.length) { message.textContent = 'No clients have authenticated yet.'; return; }
        message.textContent = '';
        const identityLabel = node('label', 'External identity'), who = node('select'); identityLabel.append(who);
        for (const row of identities) {
          const choice = node('option', [...new Set([row.client, row.oauthClientId, row.subject].filter(Boolean))].join(' · '));
          choice.value = row.id; who.append(choice);
        }
        const modeLabel = node('label', 'Tool access'), mode = node('select'); modeLabel.append(mode);
        for (const [value, text] of [['inherit', 'Use instance defaults'], ['allow', 'Only listed tools']]) {
          const choice = node('option', text); choice.value = value; mode.append(choice);
        }
        const toolsLabel = node('label', 'Tool names (comma-separated; empty allows none)'), names = node('input'); toolsLabel.append(names);
        const toggle = () => { toolsLabel.hidden = mode.value === 'inherit'; };
        const load = () => {
          const row = identities.find(item => item.id === who.value);
          mode.value = row.tools === null ? 'inherit' : 'allow'; names.value = row.tools?.join(', ') ?? ''; toggle(); message.textContent = '';
        };
        who.onchange = load; mode.onchange = toggle;
        const save = button('Save tool access', async () => {
          const row = identities.find(item => item.id === who.value);
          for (const field of [who, mode, names, save]) field.disabled = true;
          try {
            const tools = mode.value === 'inherit' ? null : names.value.split(/[\s,]+/).filter(Boolean);
            ({ tools: row.tools } = await controls.setExternalTools(agentId, row.id, tools));
            load(); message.textContent = 'Saved.';
          } catch { message.textContent = 'Could not confirm tool access was saved. Reopen to check before trying again.'; }
          finally { for (const field of [who, mode, names, save]) field.disabled = false; }
        });
        root.append(identityLabel, modeLabel, toolsLabel, save); load();
      }).catch(() => { message.textContent = 'Could not load MCP identities.'; });
    });
  }
  function mcpOAuthDialog(agentId, name) {
    const sendOAuth = input => request(`/api/workspace/agents/${encodeURIComponent(agentId ?? 'local')}/request`, { capability: 'messages', input: { action: 'mcp-oauth', ...input } });
    const content = openWorkspaceDialog(`MCP sign-in · ${name}`, root => {
      root.classList.add('mcp-oauth-dialog');
      const message = node('p', 'Loading MCP servers…'), list = node('div', undefined, 'mcp-oauth-content'); root.append(message, list);
      const setup = node('div'); root.append(setup);
      void sendOAuth({ operation: 'list' }).then(({ servers, accountSetup }) => {
        message.textContent = servers.length ? 'Select an MCP server to sign in.' : 'No OAuth-enabled MCP servers configured.';
        if (accountSetup) for (const server of servers) list.append(button(`Set up account · ${server.name}`, async () => {
          setup.replaceChildren(node('p', 'Checking account setup…'));
          try {
            const { url } = await sendOAuth({ operation: 'account-setup', server: server.name });
            const target = new URL(url);
            const ticketed = /^\?ticket=[A-Za-z0-9_-]{43}$/.test(target.search);
            if (!(target.protocol === 'https:' || target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
              || target.username || target.password || target.pathname !== '/hayate-oauth/account' || (target.search && !ticketed) || target.hash) throw Error();
            const link = node('a', 'Open gateway account setup'); link.href = target.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
            setup.replaceChildren(node('p', ticketed
              ? 'Open the one-time setup link, set the username and password on the gateway, then return here to sign in.'
              : 'Set the username and password on the gateway using its owner setup key, then return here to sign in.'), link);
          } catch { setup.replaceChildren(node('p', 'Account setup is unavailable. Manage external accounts at your identity provider.')); }
        }));
        for (const server of servers) list.append(button(`Sign in · ${server.name}`, async () => {
          try {
            message.textContent = 'Starting sign-in…';
            const started = await sendOAuth({ operation: 'start', server: server.name });
            list.replaceChildren();
            let state = started;
            while (state.status === 'starting' && content.open) { await new Promise(resolve => setTimeout(resolve, 500)); state = await sendOAuth({ operation: 'status', id: started.id }); }
            if (state.status === 'complete') { message.textContent = 'Signed in.'; return; }
            if (state.status !== 'waiting' || !state.url) { message.textContent = 'Sign-in failed. Please try again.'; return; }
            const link = node('a', 'Open authorization page'); link.href = state.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
            const label = node('label', 'Redirect URL');
            const input = node('input'); input.type = 'url'; input.placeholder = 'Paste the complete redirect URL'; input.autocomplete = 'off'; label.append(input);
            message.textContent = 'Open the authorization page, approve access, then paste the full redirected URL below.';
            const submit = button('Complete sign-in', async () => {
              try { await sendOAuth({ operation: 'submit', id: started.id, redirectUrl: input.value }); input.value = ''; message.textContent = 'Completing sign-in…';
                const check = async () => {
                  try {
                    const result = await sendOAuth({ operation: 'status', id: started.id });
                    if (['starting', 'waiting', 'pending'].includes(result.status)) { if (content.open) setTimeout(() => { if (content.open) void check(); }, 1000); return; }
                    message.textContent = result.status === 'complete' ? 'Signed in successfully.' : 'Sign-in failed. Close this dialog and try again.';
                    if (result.status === 'complete') list.replaceChildren();
                  } catch (error) { message.textContent = `Could not check sign-in status: ${error.message}`; }
                };
                await check();
              } catch (error) { message.textContent = error.message; }
            });
            list.append(link, label, submit);
          } catch (error) { message.textContent = error.message; }
        }));
      }).catch(error => { message.textContent = error.message; });
    });
    return content;
  }
  // Picks the order of one agent's chats. Custom starts from the order the operator sees now, so nothing jumps when switching to it.
  function chooseSort(agentId, mode, source) {
    const owner = ownerOf(agentId), patch = { sort: { agent: owner, mode } };
    if (mode === 'custom' && !customOrderOf(preferences.value, agentId).length) {
      const visible = (source?.streams ?? []).filter(item => !assignmentFor(agentId??'local',item) && !item.deleted && !item.archived && !isHidden('chat', agentId, item.id));
      const keys = sortChats(visible, sortOf(preferences.value, agentId), { agentId }).map(item => chatKey(agentId, item.id));
      if (keys.length) patch.order = { agent: owner, keys };
    }
    return preferences.update(patch).catch(error => notice(`The order could not be saved: ${error.message}`));
  }
  // Settings of the dormant area: this agent's interval (empty = the central default) and the central default itself. Hours; 0 = never.
  function dormantDialog(agentId, name, { centralOnly = false } = {}) {
    openWorkspaceDialog(centralOnly ? 'Ruhend / Dormant' : `Ruhend / Dormant · ${name}`, root => {
      root.classList.add('mcp-oauth-dialog');
      const intro = node('p', 'A chat without activity for this many hours moves to the area "Ruhend / Dormant" below the list. Nothing is removed. 0 = never.');
      const status = node('p', ''); status.setAttribute('role', 'status');
      const hoursInput = (label, placeholder) => { const wrapper = node('label', label); const input = styleControl(document.createElement('input')); input.type = 'text'; input.inputMode = 'numeric'; input.placeholder = placeholder; wrapper.append(input); return { wrapper, input }; };
      const own = centralOnly ? undefined : hoursInput(`Interval for ${name} (hours; empty = central default)`, String(preferences.value.dormant.hours));
      const central = hoursInput('Central default for all agents (hours)', String(DEFAULT_DORMANT_HOURS));
      if (own) own.input.value = hasOwnDormant(preferences.value, agentId) ? String(preferences.value.dormant.agents[ownerOf(agentId)]) : '';
      central.input.value = String(preferences.value.dormant.hours);
      const save = button('Save', async () => {
        const centralHours = parseHours(central.input.value), ownText = own?.input.value.trim() ?? '', ownHours = ownText === '' ? null : parseHours(ownText);
        if (centralHours === undefined || ownHours === undefined) { status.textContent = 'Enter whole hours from 0 to 8760.'; return; }
        save.disabled = true; status.textContent = '';
        try {
          if (centralHours !== preferences.value.dormant.hours) await preferences.update({ dormant: { agent: null, hours: centralHours } });
          if (own && ownHours !== (hasOwnDormant(preferences.value, agentId) ? preferences.value.dormant.agents[ownerOf(agentId)] : null)) await preferences.update({ dormant: { agent: ownerOf(agentId), hours: ownHours } });
          status.textContent = preferences.serverBacked ? 'Saved.' : 'Saved in this browser only.';
        } catch (error) { status.textContent = error.message || 'Could not be saved.'; } finally { save.disabled = false; }
      });
      root.append(intro, ...(own ? [own.wrapper] : []), central.wrapper, save, status);
    });
  }
  function renderAgentTree(source, agentId, name, connected) {
    const fragment = node('section', undefined, 'workspace-agent-group'); fragment.dataset.agentId = agentId ?? 'local';
    const choose = () => { agentPicker.value = agentId ?? 'local'; agentPicker.onchange(); };
    const header = node('div', undefined, 'workspace-agent-header workspace-agent-heading-row');
    const label = button(name, choose); label.className = 'workspace-agent-heading';
    if (connected === false) label.append(node('span', ' · Offline', 'workspace-agent-connection'));
    const add = workspaceIconButton('plus', `New chat with ${name}`, () => newAgentChat(agentId ?? 'local'));
    const more = workspaceIconButton('more-vertical', `${canBindSessions(source.features) ? 'Actions' : 'Settings'} for agent ${name}`, event => popup(event, [
      ...(agentId && canBindSessions(source.features) ? [[source.features?.includes('session-bindings-v1') ? 'Select sessions…' : 'Select PI sessions…', () => selectPiSessions(agentId)]] : []),
      ...(canOpenWorkList(agentId ?? 'local') ? [[`${workListLabel(agentId ?? 'local')}…`, () => openOrders(agentId ?? 'local', name)]] : []),
      ...(controls.canManageHermesMcpServer(agentId ?? 'local') ? [['MCP server…', () => hermesMcpServerDialog(agentId ?? 'local', name)]] : []),
      ...(controls.canManageExternalTools(agentId ?? 'local') ? [['MCP tool access…', () => mcpToolAccessDialog(agentId ?? 'local', name)]] : []),
      ...(controls.canManageAgentSettings(agentId ?? 'local') ? [['Update restart…', () => updateRestartDialog(agentId ?? 'local', name)]] : []),
      ...(agentId ? [['Refresh chats', () => showAgentStreams(agentId)]] : []),
      ...(agentId && agentRoster.find(item => item.id === agentId)?.features?.includes('project-create-v1') ? [['New project…', () => remoteProjectDialog(agentId)]] : []),
      ...(agentId && agentRoster.find(item => item.id === agentId)?.features?.includes('stream-lifecycle-v1') ? [['Archived / removed chats…', () => restoreRemoteChats(agentId, source)]] : []),
      ...((agentId ?? 'local') === 'local' && !unifiedLocal ? capabilities['local-mcp-oauth-v1'] === 1 : source.features?.includes('mcp-oauth-v1')) ? [['MCP sign-in…', () => mcpOAuthDialog(agentId ?? 'local', name)]] : [],
      ['New chat', () => newAgentChat(agentId ?? 'local')],
      ['Hide agent from sidebar', () => setAgentHidden(agentId ?? 'local', true)],
    ]));
    label.classList.add(...headingButtonClass.split(' '));
    // Sort icon: the order of this agent's chats (stored per operator on the server, so it is the same on every device).
    const sorting = sortOf(preferences.value, agentId), sortLabel = SORT_MODES.find(item => item.value === sorting)?.label ?? '';
    const sortButton = workspaceIconButton('sort', `Sort chats of ${name}`, event => popup(event, [
      ...SORT_MODES.map(mode => [`${mode.value === sorting ? '✓' : '\u2003'} ${mode.label}`, () => chooseSort(agentId, mode.value, source)]),
      ['Ruhend / Dormant…', () => dormantDialog(agentId, name)],
    ]));
    sortButton.dataset.sortButton = ''; sortButton.title = `Sort: ${sortLabel}`;
    header.append(label, add, sortButton, more); fragment.append(header);
    // Drag the agent (with its chats) to another place in the list: drop it on another agent.
    header.draggable = true;
    // While dragging, a line shows where the agent lands: above or below the agent under the pointer.
    header.ondragstart = event => { event.dataTransfer.setData(AGENT_GROUP, fragment.dataset.agentId); event.dataTransfer.effectAllowed = 'move'; fragment.classList.add('is-dragging'); beginDrag({ kind: 'agent', agentId: fragment.dataset.agentId }); };
    header.ondragend = endDrag;
    fragment.ondragover = event => {
      if (drag?.kind !== 'agent') return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move'; clearDropMarks();
      if (drag.agentId === fragment.dataset.agentId) return;
      const rect = fragment.getBoundingClientRect();
      fragment.classList.add(event.clientY > rect.top + rect.height / 2 ? 'is-drop-after' : 'is-drop-before');
    };
    fragment.ondragleave = event => { if (!fragment.contains(event.relatedTarget)) fragment.classList.remove('is-drop-before', 'is-drop-after'); };
    fragment.ondrop = event => {
      const dragged = event.dataTransfer.getData(AGENT_GROUP), target = fragment.dataset.agentId;
      if (!dragged || dragged === target) return;
      event.preventDefault();
      const shown = [...tree.querySelectorAll('.workspace-agent-group')].map(item => item.dataset.agentId).filter(id => id !== dragged);
      const rect = fragment.getBoundingClientRect(), after = event.clientY > rect.top + rect.height / 2;
      shown.splice(shown.indexOf(target) + (after ? 1 : 0), 0, dragged);
      localStorage.setItem('workspace.agent-order', JSON.stringify([...shown, ...agentOrder().filter(id => !shown.includes(id))]));
      renderTree();
    };
    const projects = source.projects.filter(p => !isHidden('project', agentId, p.id) && !p.deleted && !p.archived && !(p.importSource === 'webui' && p.title === 'Existing chats' && !p.parentId && !Object.keys(p.settings ?? {}).length && !source.projects.some(child => child.parentId === p.id)));
    const query = $('search').value.toLocaleLowerCase();
    // Bound external sessions without a title remain available through the session picker and direct links.
    const hasSessionBindings = source.features?.includes('session-bindings-v1');
    const streams = source.streams.filter(s => !assignmentFor(agentId??'local',s) && (!hasSessionBindings || s.title?.trim())
      && !s.deleted && !s.archived && !isHidden('chat', agentId, s.id) && !isHidden('project', agentId, s.projectId)
      && !source.projects.some(p => p.id === s.projectId && (p.deleted || p.archived)));
    const chatLabel = stream => stream.title?.trim() ? stream.title : 'Untitled chat';
    const matches = stream => chatLabel(stream).toLocaleLowerCase().includes(query);
    const notPinned = stream => !isPinned(agentId, stream.id);
    let resting = new Set(); // ids of the chats that rest; set once the standalone list is built (before any project list is drawn)
    const sortMode = sortOf(preferences.value, agentId);
    const ordered = list => sortChats(list, sortMode, { agentId, order: customOrderOf(preferences.value, agentId) });
    // A chat of THIS agent may be dropped into another project (or out of its project); the target under the pointer is outlined.
    const chatDropTarget = (element, projectId) => {
      element.ondragover = event => {
        if (drag?.kind !== 'chat' || drag.agentId !== ownerOf(agentId) || drag.projectId === projectId) return;
        event.preventDefault(); event.dataTransfer.dropEffect = 'move';
        if (!element.classList.contains('is-drop-target')) { clearDropMarks(); element.classList.add('is-drop-target'); }
      };
      element.ondragleave = event => { if (!element.contains(event.relatedTarget)) element.classList.remove('is-drop-target'); };
    };
    function row(stream) {
      const element = node('div', undefined, 'workspace-stream-row'); element.dataset.streamId = stream.id;
      const status = commandLabel(stream.command);
      const title = chatLabel(stream) + (status ? ' · ' + status : '');
      const select = button(`${stream.unread ? '● ' : ''}${title}`, () => agentId ? selectRemote(agentId, stream.id) : selectStream(stream.id));
      select.classList.add(...rowButtonClass.split(' '));
      if (agentId) { select.addEventListener('pointerenter', () => prefetchRemote(agentId, stream.id)); select.addEventListener('focus', () => prefetchRemote(agentId, stream.id)); }
      select.setAttribute('aria-current', String(stream.id === (remoteSelection?.streamId ?? streamId)));
      const more = workspaceIconButton('more-vertical', `Settings for ${title}`, event => agentId ? remoteStreamMenu(stream, event, agentId, source) : streamMenu(stream, event));
      element.append(select, more); element.oncontextmenu = event => { event.preventDefault(); if (agentId) remoteStreamMenu(stream, event, agentId, source); else streamMenu(stream, event); };
      element.draggable = true;
      element.ondragstart = event => {
        if (agentId) event.dataTransfer.setData(REMOTE_STREAM, JSON.stringify({ agentId, streamId: stream.id })); else event.dataTransfer.setData('application/x-hayate-stream', stream.id);
        if (isPinned(agentId, stream.id)) event.dataTransfer.setData('application/x-hayate-pin', pinKey(agentId, stream.id));
        event.dataTransfer.effectAllowed = 'move'; element.classList.add('is-dragging');
        beginDrag({ kind: 'chat', agentId: ownerOf(agentId), streamId: stream.id, projectId: stream.projectId ?? null, pinKey: pinKey(agentId, stream.id), pinned: isPinned(agentId, stream.id) });
      };
      element.ondragend = endDrag;
      // Own order: a chat dropped on a chat of the same list (same project, or both outside any project) goes in front of / behind it.
      // Anything else (another project, a pin) is handled by the list around it as before.
      if (sortMode === 'custom' && !isPinned(agentId, stream.id)) {
        element.classList.add('is-reorderable');
        const sameList = () => drag?.kind === 'chat' && drag.agentId === ownerOf(agentId) && !drag.pinned && drag.streamId !== stream.id && drag.projectId === (stream.projectId ?? null);
        const lower = event => { const box = element.getBoundingClientRect(); return event.clientY > box.top + box.height / 2; };
        element.addEventListener('dragover', event => {
          if (!sameList()) return;
          event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move'; clearDropMarks();
          element.classList.add(lower(event) ? 'is-drop-last' : 'is-drop-before');
        });
        element.addEventListener('dragleave', event => { if (!element.contains(event.relatedTarget)) element.classList.remove('is-drop-before', 'is-drop-last'); });
        element.addEventListener('drop', event => {
          if (!sameList()) return;
          event.preventDefault(); event.stopPropagation();
          const rows = [...element.parentElement.querySelectorAll(':scope > .workspace-stream-row.is-reorderable')], keys = rows.map(item => chatKey(agentId, item.dataset.streamId));
          const next = rows[rows.indexOf(element) + 1], before = lower(event) ? (next ? chatKey(agentId, next.dataset.streamId) : null) : chatKey(agentId, stream.id);
          // A chat from the dormant area is dragged into this list: it joins the shown ones (and is no longer unknown to `reorder`).
          const dragged = chatKey(agentId, drag.streamId); if (!keys.includes(dragged)) keys.push(dragged);
          const keysNow = reorder(keys, dragged, before, customOrderOf(preferences.value, agentId)); clearDropMarks();
          if (keysNow) preferences.update({ order: { agent: ownerOf(agentId), keys: keysNow } }).catch(error => notice(`The order could not be saved: ${error.message}`));
        });
      }
      if (isPinned(agentId, stream.id)) {
        element.classList.add('is-pinned'); element.dataset.pinKey = pinKey(agentId, stream.id);
        const mark = node('span', undefined, 'workspace-pin-mark'); mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', 'Pinned'); mark.title = 'Pinned';
        select.prepend(mark);
      }
      return element;
    }
    const activity = project => Math.max(project.updatedAt ?? 0, ...streams.filter(s => s.projectId === project.id).map(s => s.updatedAt ?? s.createdAt ?? 0));
    function children(parent = null, visited = new Set()) {
      const group = node('div', undefined, 'workspace-group');
      const entries = projects.filter(p => !visited.has(p.id) && (p.parentId === parent || (parent === null && !projects.some(other => other.id === p.parentId))));
      entries.sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id));
      for (const project of entries) {
        const details = node('details'); details.dataset.projectId = project.id;
        const key = `workspace.expand.${agentId ?? 'local'}.${project.id}`;
        details.open = !!query || sessionStorage.getItem(key) !== 'false';
        const members = ordered(streams.filter(s => s.projectId === project.id && matches(s) && notPinned(s) && !resting.has(s.id)));
        const summary = node('summary');
        const label = button(`${members.some(s => s.unread) ? '● ' : ''}${project.title}`, () => { browsingAgent = agentId; peerState = agentId ? source : undefined; return selectProject(project.id); });
        const toggle = workspaceIconButton('chevron-right', `Expand or collapse ${project.title}`, () => {}, `workspace-disclosure ${disclosureClass}`);
        const updateExpanded = () => toggle.setAttribute('aria-expanded', String(details.open));
        toggle.onclick = event => { event.preventDefault(); details.open = !details.open; updateExpanded(); sessionStorage.setItem(key, String(details.open)); };
        details.ontoggle = updateExpanded; updateExpanded();
        const more = workspaceIconButton('more-vertical', `Settings for ${project.title}`, event => agentId ? protocolProjectMenu(project, event, agentId, source) : projectMenu(project, event));
        label.classList.add(...rowButtonClass.split(' ')); summary.append(label, toggle, more);
        if (agentId) {
          chatDropTarget(summary, project.id);
          summary.ondrop = event => {
            const raw = event.dataTransfer.getData(REMOTE_STREAM); if (!raw) return;
            event.preventDefault(); event.stopPropagation();
            const dropped = JSON.parse(raw); if (dropped.agentId === agentId) void moveRemoteStream(agentId, dropped.streamId, project.id);
          };
        } else {
          chatDropTarget(summary, project.id);
          summary.ondrop = run(async event => { event.preventDefault(); await change('streams', event.dataTransfer.getData('application/x-hayate-stream'), { projectId: project.id }); });
        }
        details.append(summary, ...members.map(row), children(project.id, new Set([...visited, project.id]))); group.append(details);
      }
      return group;
    }
    const standalone = node('section', undefined, 'standalone-chats'); standalone.setAttribute('aria-label', 'Chats without project');
    const loose = streams.filter(s => !projects.some(p => p.id === s.projectId) && matches(s) && notPinned(s));
    // Chats that rest (no activity for the agent's interval) leave their list, also inside a project, for the "Dormant" area below; nothing is
    // removed. A working chat and one with news stay where they are, searching shows everything, and the area opens by itself when it holds the open chat.
    const hours = query ? 0 : dormantHours(preferences.value, agentId);
    const { dormant } = splitDormant(ordered(streams.filter(s => matches(s) && notPinned(s))), hours);
    resting = new Set(dormant.map(item => item.id));
    const active = ordered(loose).filter(item => !resting.has(item.id));
    standalone.append(...active.map(row));
    if (agentId) {
      chatDropTarget(standalone, null);
      standalone.ondrop = event => {
        const raw = event.dataTransfer.getData(REMOTE_STREAM); if (!raw) return;
        event.preventDefault(); const dropped = JSON.parse(raw); if (dropped.agentId === agentId) void moveRemoteStream(agentId, dropped.streamId, null);
      };
    }
    if (!agentId) {
      chatDropTarget(standalone, null);
      standalone.ondrop = run(async event => { event.preventDefault(); await change('streams', event.dataTransfer.getData('application/x-hayate-stream'), { projectId: null }); });
      if (!standalone.childElementCount) standalone.append(node('p', 'Drop a chat here to remove its project.', 'workspace-context'));
    }
    // The dormant area: collapsed, below the chats in use. Its state is remembered per agent in this tab; it opens by itself when it holds the open chat.
    const dormantArea = dormant.length ? node('details', undefined, 'workspace-dormant') : null;
    if (dormantArea) {
      const key = `workspace.dormant.${ownerOf(agentId)}`, openId = remoteSelection?.agentId === agentId ? remoteSelection.streamId : agentId ? undefined : streamId;
      dormantArea.open = sessionStorage.getItem(key) === 'true' || dormant.some(item => item.id === openId);
      dormantArea.addEventListener('toggle', () => { try { sessionStorage.setItem(key, String(dormantArea.open)); } catch { /* A blocked store only forgets the state. */ } });
      const summary = node('summary'); summary.title = `No activity for ${hours} h or more`;
      summary.append(dockIcon('chevron-right'), node('span', `Ruhend / Dormant · ${dormant.length}`));
      dormantArea.append(summary, ...dormant.map(row));
    }
    // The pinned chats of this agent, first, in the operator's order. They are shown whatever their project (the project list below keeps them too only when not pinned).
    const pinnedStreams = pinnedOf(pinnedKeys(), agentId, streams.filter(matches));
    {
      // Dropping a chat of this agent here pins it at that place; dropping a pinned one moves it. With nothing pinned yet a drop zone shows up while dragging.
      const section = node('section', undefined, pinnedStreams.length ? 'workspace-pinned' : 'workspace-pin-drop'); if (pinnedStreams.length) section.dataset.agentId = agentId ?? 'local';
      if (pinnedStreams.length) { section.setAttribute('aria-label', `Pinned chats of ${name}`); section.append(...pinnedStreams.map(row)); }
      else section.append(node('p', 'Drop a chat here to pin it'));
      const rects = () => [...section.querySelectorAll('.workspace-stream-row')].map(item => { const box = item.getBoundingClientRect(); return { key: item.dataset.pinKey, top: box.top, bottom: box.bottom, element: item }; });
      const accepts = () => drag?.kind === 'chat' && drag.agentId === ownerOf(agentId);
      section.ondragover = event => {
        if (!accepts()) return;
        event.preventDefault(); event.dataTransfer.dropEffect = 'move'; clearDropMarks(); section.classList.add('is-drop-target');
        if (!pinnedStreams.length) return;
        const list = rects(), before = dropBefore(list, event.clientY, drag.pinKey);
        (list.find(item => item.key === before)?.element ?? section.lastElementChild)?.classList.add(before ? 'is-drop-before' : 'is-drop-last');
      };
      section.ondragleave = event => { if (!section.contains(event.relatedTarget)) clearDropMarks(); };
      section.ondrop = event => {
        if (!accepts()) return;
        event.preventDefault(); const key = drag.pinKey, before = dropBefore(rects(), event.clientY, key); clearDropMarks();
        const patch = pinnedKeys().includes(key) ? movePatch(pinnedKeys(), key, before) : { pin: [key], ...(before ? { move: { key, before } } : {}) };
        if (patch) savePins(patch);
      };
      fragment.append(section);
    }
    fragment.append(children(), standalone); if (dormantArea) fragment.append(dormantArea); return fragment;
  }
  const durableChatAgent = selection => capabilities['chat-outbox-v1'] === 1 && selection && agentRoster.find(agent => agent.id === selection.agentId && agent.durableChat);
  const canQueueOffline = selection => durableChatAgent(selection)?.connected === false && !selection.conversation?.readOnly && Boolean(selection.conversation || agentSnapshots.get(selection.agentId)?.streams?.some(stream => stream.id === selection.streamId));
  const outbox = createChatOutboxClient({ request, onChange: (agentId, id) => {
    const selection = remoteSelection;
    if (selection?.agentId !== agentId || selection.streamId !== id || management) return;
    renderOutboxStatus();
    // Status frames can overtake both the POST and the transcript read. Paint
    // from memory without cancelling the in-flight authoritative read.
    if (selection.conversation && !selection.warm) {
      selection.signature = undefined;
      void showRemote(selection, true, undefined, true).catch(() => {});
    }
  } });
  function renderOutboxStatus() {
    const selection = remoteSelection;
    // On reload another tab's queued entries have no message body. Keep a
    // backlog/error hint for those, never a global success receipt.
    const rows = !management && selection ? outbox.list(selection.agentId, selection.streamId) : [];
    const unplaced = rows.filter(row => (row.state === 'queued' || row.state === 'sending') && !outbox.hasPreview(row));
    const known = unplaced.length && new Set(selection.history?.filter(message => message.role === 'user').map(message => message.id));
    const outstanding = unplaced.filter(row => !known.has(row.id)).length;
    const failed = rows.filter(row => row.state === 'failed');
    const text = [];
    if (outstanding) text.push(`${outstanding} ${outstanding === 1 ? 'message' : 'messages'} saved by WebUI; awaiting agent admission.`);
    if (failed.length) text.push(`${failed.length} ${failed.length === 1 ? 'message' : 'messages'} not confirmed by the agent. ${failed.at(-1).error?.message ?? ''}`.trim());
    outboxStatus.textContent = text.join(' '); outboxStatus.hidden = !text.length;
  }
  function refreshOutbox(selection = remoteSelection) {
    if (durableChatAgent(selection)) void outbox.refresh(selection.agentId, selection.streamId).catch(() => {});
  }
  function renderTargets() {
    renderFolder();
    renderOutboxStatus();
    syncDraft();
    composer.hidden = management;
    const slashAgent = remoteSelection?.agentId ?? browsingAgent;
    const slashStream = remoteSelection?.streamId ?? streamId;
    const slashProject = !slashStream && (slashAgent ? newChatDestination() : projectId);
    const slashCwd = slashAgent && !slashStream && !slashProject && folderChoice?.agentId === slashAgent ? folderChoice.cwd : undefined;
    slashCompletion.setScope(management || (!slashAgent && capabilities['local-agent'] === false) ? undefined : {
      ...(slashAgent ? { agentId: slashAgent } : {}),
      ...(slashStream ? { streamId: slashStream } : slashProject ? { projectId: slashProject } : slashCwd ? { cwd: slashCwd } : {}),
    });
    if (management) { agentLabel.hidden = true; projectLabel.hidden = true; chatContext.hidden = true; return; }
    const offlineQueue = canQueueOffline(remoteSelection);
    if (sendLabel && !uploading.size) sendLabel.textContent = offlineQueue ? 'Warteschlange' : defaultSendLabel;
    send.setAttribute('aria-label', offlineQueue ? 'Queue message' : 'Send ↑');
    send.title = offlineQueue ? 'Für spätere Zustellung speichern (Enter)' : 'Senden (Enter)';
    send.disabled = sending() || creatingModelChat || !!remoteSelection?.modelPending || remoteSelection?.conversation?.readOnly === true || (remoteSelection?.stale === true && !offlineQueue) || capabilities['local-agent'] === false && !browsingAgent && !remoteSelection;
    const existing = Boolean(streamId || remoteSelection);
    agentLabel.hidden = existing; projectLabel.hidden = existing; chatContext.hidden = !existing; myMessages.hidden = !existing;
    const agentId = remoteSelection?.agentId ?? browsingAgent;
    if (!remoteSelection) piMode.hidden = agentId ? true : capabilities['local-delivery-mode-v1'] !== 1;
    agentPicker.value = agentId ?? 'local';
    const source = agentId ? agentSnapshots.get(agentId) : state;
    projectPicker.setOptions([{ value: '', label: 'No project' }, ...(source?.projects ?? []).filter(p => !p.deleted && !p.archived && p.importSource !== 'webui').map(p => ({ value: p.id, label: p.title }))]);
    projectPicker.value = projectId ?? '';
    setText(chatContext, `${agentId ? agentRoster.find(a => a.id === agentId)?.name ?? 'Remote agent' : state.agent}${projectId ? ' · ' + (source?.projects.find(p => p.id === projectId)?.title ?? 'Project') : ''}`);
    renderAgentLifecycle(remoteSelection?.conversation?.lifecycle ?? source?.lifecycle);
    if (existing && !remoteSelection) connection(!source?.unavailable);
  }
  function renderDashboard() {
    clearLocalHistory();
    const project = state.projects.find(p => p.id === projectId);
    headingText.textContent = project?.title ?? peerState?.projects?.find(p => p.id === projectId)?.title ?? 'New chat';
    const fragment = document.createDocumentFragment();
    const welcome = node('div', undefined, 'workspace-welcome');
    welcome.append(node('h2', 'What would you like to do today?'), node('p', 'Start a conversation. Organize it into a project whenever you want.'));
    fragment.append(welcome);
    const agent = agentRoster.find(item => item.id === browsingAgent);
    if (agent?.features?.includes('new-chat-model-v1') && agent.features.includes('idempotent-stream-create')) {
      const agentId = agent.id;
      const destination = newChatDestination();
      const cwd = !destination && canChooseDirectory(agent.features) ? newChatCwd(agentId) : '';
      const draftKey = JSON.stringify([agentId, destination, cwd]);
      const choiceKey = newChatModelChoiceKey(agentId, destination);
      const loadDefaults = stillCurrent => startupRequest(agentId, { action: 'new-chat-models', projectId: destination, ...(cwd ? { cwd } : {}) }, stillCurrent);
      const repaint = () => {
        if (browsingAgent === agentId && !remoteSelection && !streamId && !management && newChatDestination() === destination &&
            (destination || !canChooseDirectory(agent.features) || newChatCwd(agentId) === cwd)) renderDashboard();
      };
      if (!newChatModelChoices.has(choiceKey)) {
        const attempt = attempts.get(`remote:${projectId}:${agentId}:new`);
        if ((attempt?.cwd ?? '') === cwd && attempt?.modelChoice && typeof attempt.modelChoice === 'object') {
          newChatModelChoices.set(choiceKey, { current: { ...attempt.modelChoice } });
        }
      }
      let draft = newChatModelChoices.get(choiceKey) ?? newChatModels.get(draftKey);
      const usesDefaults = () => newChatModels.get(draftKey) === draft && !newChatModelChoices.has(choiceKey);
      if (!draft) {
        draft = { loading: true, current: {} }; newChatModels.set(draftKey, draft);
        loadDefaults(usesDefaults).then(result => {
          if (!usesDefaults()) return;
          draft.loading = false; draft.models = result.models ?? []; draft.current = result.current ?? {};
          repaint();
        }).catch(error => {
          if (newChatModels.get(draftKey) !== draft) return;
          draft.loading = false;
          if (error.code === 'navigation-changed') newChatModels.delete(draftKey);
          else draft.error = true;
          repaint();
        });
      }
      const refreshDefaults = async () => {
        if (!usesDefaults() || draft.loading || draft.error || draft.refreshing) return;
        draft.refreshing = true;
        try {
          const result = await loadDefaults(usesDefaults);
          if (!usesDefaults()) return;
          const models = result.models ?? [], current = result.current ?? {};
          if (JSON.stringify([models, current]) === JSON.stringify([draft.models, draft.current])) return;
          draft.models = models; draft.current = current;
          repaint();
        } catch { /* The picker remains usable with the last known defaults. */ }
        finally { draft.refreshing = false; }
      };
      draft.refreshDefaults = refreshDefaults;
      const labelOf = () => draft.loading ? 'Loading model and effort…' : draft.error ? 'Retry loading model and effort' : `${draft.current.model ?? 'Default model'}${draft.current.thinking ? ` · ${draft.current.thinking}` : ''}`;
      // Keep the same anchor across repaints and folder changes after a choice.
      const choose = draft.button ??= node('button');
      choose.type = 'button';
      choose.onclick = run(() => {
        if (draft.error) { newChatModels.delete(draftKey); renderDashboard(); return; }
        void refreshDefaults();
        return openModelPicker(choose, {
          load: async () => {
            // A restored submission already has a choice; fetch its catalogue only if the user opens the picker.
            draft.models ??= (await loadDefaults()).models ?? [];
            return { models: draft.models, current: draft.current };
          },
          apply: async choice => {
            draft.current = { ...draft.current, ...choice };
            if (newChatModels.get(draftKey) === draft) newChatModels.delete(draftKey);
            newChatModelChoices.set(choiceKey, draft);
            choose.textContent = choose.title = labelOf();
            return { current: draft.current };
          },
        });
      });
      choose.textContent = choose.title = labelOf();
      choose.disabled = draft.loading;
      choose.setAttribute('aria-label', draft.error ? 'Retry loading model and effort' : 'Choose model and effort');
      welcome.append(choose);
    } else if (agent?.features?.includes('session-model-v1') && agent.features.includes('idempotent-stream-create')) {
      const choose = button('Choose model and effort', async () => {
        if (sending() || creatingModelChat) return;
        creatingModelChat = true; choose.disabled = true; send.disabled = true;
        const agentId = browsingAgent, revision = navigationRevision;
        const destination = projectId ?? (peerState?.projects?.length === 1 ? peerState.projects[0].id : null);
        try {
          if (!destination && !agent.features.includes('standalone-chats')) throw Error('Choose a shared project; this agent has not enabled standalone chats.');
          const key = `workspace.model-create:${agentId}:${destination ?? ''}`;
          let attempt;
          try { attempt = JSON.parse(sessionStorage.getItem(key)); } catch { /* Ignore corrupt browser state. */ }
          const cwd = !destination && canChooseDirectory(agent.features) ? newChatCwd(agentId) : '';
          // Changed folder means a new submission; never reuse an uncertain create key with a different payload.
          if (!attempt || (attempt.cwd ?? '') !== cwd) attempt = { creationKey: crypto.randomUUID(), cwd };
          else if (attempt.cwd === undefined) attempt.cwd = cwd;
          sessionStorage.setItem(key, JSON.stringify(attempt));
          const stream = await startupRequest(agentId, { action: 'create', projectId: destination, title: 'New chat', idempotencyKey: attempt.creationKey, ...(attempt.cwd ? { cwd: attempt.cwd } : {}) });
          if (revision !== navigationRevision) return;
          await showAgentStreams(agentId);
          if (revision !== navigationRevision) return;
          await selectRemote(agentId, stream.id);
          sessionStorage.removeItem(key);
          if (remoteSelection?.agentId === agentId && remoteSelection.streamId === stream.id) meterSlot.querySelector('[data-model-picker]')?.click();
        } finally { creatingModelChat = false; choose.disabled = false; send.disabled = sending() || !!remoteSelection?.modelPending || remoteSelection?.stale === true || remoteSelection?.conversation?.readOnly === true; }
      });
      welcome.append(choose);
    }

    body.replaceChildren(fragment);
  }
  function renderConversation(stream) {
    headingText.textContent = stream.title;
    connection(!stream.unavailable && !stream.readOnly);
    renderAgentLifecycle(stream.lifecycle ?? state.lifecycle);
    // Stop in the composer, as on every other agent: only where this agent announces it (`local-turn-control-v1`).
    piStop.hidden = stream.readOnly === true || !controls.canStop('local');
    // The same model picker as a relayed agent's chat (feature `local-model-v1` of this dashboard's own agent).
    const pickLocal = !stream.readOnly && controls.canPickModel('local') ? button => openModelPicker(button, {
      load: () => controls.models('local', stream.id),
      apply: choice => controls.chooseModel('local', stream.id, choice),
      onChanged: result => { if (streamId !== stream.id || !result?.current) return; const usage = { ...(stream.usage ?? {}), model: result.current.model, thinkingLevel: result.current.thinking }; stream.usage = usage; showMeter(renderContextMeter(usage, pickLocal), `local:${stream.id}`); },
    }) : undefined;
    paintMeter(stream.usage, pickLocal, `local:${stream.id}`);
    const previousScrollTop = body.scrollTop;
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight <= 8;
    const fragment = document.createDocumentFragment();
    if (localHistory?.id !== stream.id) {
      clearLocalHistory();
      localHistory = { id: stream.id, viewport: createHistoryViewport({ scroller: body, render: message => {
        if (message.commandStatus) return renderCommand(message);
        const row = renderChatMessage(message, new Set(), chatMarkdown, message.live ? ['reply', 'copy'] : actionsFor([...(capabilities['local-message-actions-v1'] === 1 ? ['fork-at-message-v1', 'rewind-from-message-v1'] : []), ...(capabilities['local-reactions-v1'] === 1 ? ['reactions-v1'] : [])]));
        hydrateImages(row, imageLoader, { agentId: '', streamId: stream.id });
        if (message.role === 'user' && message.accepted === false && !stream.readOnly) {
          const retry = retryIcon(async () => {
            if (retry.disabled) return;
            retry.disabled = true;
            try {
              await refresh();
              const current = state.streams.find(item => item.id === stream.id)?.messages?.find(item => item.id === message.id);
              const attempt = attempts.get(stream.id);
              if (current?.accepted === true) {
                if (attempt?.id === message.id) { attempts.delete(stream.id); sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); }
                return;
              }
              // The legacy endpoint does not expose a definite rejection receipt or
              // retry payload on old rows. Never reconstruct from display text.
              throw Error('Delivery is still unconfirmed. The message was not resent.');
            } finally { retry.disabled = false; }
          });
          row.append(retry);
        }
        return row;
      }, guard: { holds, defer } }) };
    }
    fragment.append(localHistory.viewport.element);
    if (stream.activity) {
      fragment.append(node('p', Object.entries(stream.activity.tools).filter(([, n]) => n).map(([name, n]) => `${name} ×${n}`).join(' · ') || 'Waiting for agent output…', 'workspace-context'));
    }
    body.replaceChildren(fragment);
    localHistory.activity = stream.activity;
    localHistory.messages = chronological(stream.messages); localHistory.viewport.update(withCommands(withLive(localHistory.messages, localHistory.activity), stream.commands)); rail.refresh(), pinned.refresh();
    stage.update(withLive(localHistory.messages, stream.activity), { key: `local:${stream.id}`, context: { agentId: 'local', streamId: stream.id, request: localToolRequest, startChat: task => startLocalTaskChat(stream, task), sendMessage: text => sendLocalChatMessage(stream, text) } });
    body.scrollTop = nearBottom ? body.scrollHeight : previousScrollTop;
    localHistory.viewport.refresh();
    if (stream.unread) run(() => change('streams', stream.id, { read: true }))();
  }
  const refreshHealth = createRefreshHealth();
  let recoveryTimer;
  function refreshFailed(target, revision) {
    if (revision !== navigationRevision) return;
    const state = refreshHealth.failure(target);
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(() => {
      if (revision === navigationRevision && target === JSON.stringify([browsingAgent, projectId, remoteSelection?.streamId])) void refreshRemote();
    }, state.delay + 1);
    // One failed read is a blink, not a lost agent: the dot turns red only when the second one in a row fails too.
    if (state.failures >= 2) connection(false);
  }
  function refreshRecovered(target, revision) {
    if (revision !== navigationRevision) return;
    if (remoteSelection?.stale) { refreshFailed(target, revision); return; }
    clearTimeout(recoveryTimer);
    refreshHealth.success(target); connection(!remoteSelection?.conversation?.readOnly);
  }
  let refreshPending = false;
  function refreshFinished() {
    remoteRefreshing = false;
    if (refreshPending) { refreshPending = false; queueMicrotask(() => void refreshRemote()); }
  }
  async function refreshRemote() {
    if (!visible || management || !unifiedLocal && capabilities['agent-hub'] !== 1) return;
    if (remoteRefreshing) { refreshPending = true; return; }
    const target = JSON.stringify([browsingAgent, projectId, remoteSelection?.streamId]);
    const refreshRevision = navigationRevision;
    if (!refreshHealth.ready(target)) return;
    if (browsingAgent) {
      remoteRefreshing = true;
      try {
        // A selected conversation does not depend on refreshing the sidebar
        // catalog first. Read it directly; discovery has its own navigation path.
        if (remoteSelection) {
          // Refresh host metadata independently of transcript streaming. No message reload or mutation.
          if (remoteSelection.stream?.streaming && !remoteSelection.headerReadPending && Date.now() - (remoteSelection.headerReadAt ?? 0) > 15000) {
            remoteSelection.headerReadAt = Date.now();
            const selection = remoteSelection;
            selection.headerReadPending = true;
            void peerRequest(selection.agentId, 'streams', { action: 'list' }).then(snapshot => {
              if (remoteSelection !== selection || refreshRevision !== navigationRevision) return;
              agentSnapshots.set(selection.agentId, mergeSnapshot(agentSnapshots.get(selection.agentId), snapshot));
              if (snapshot.lifecycle && selection.conversation) selection.conversation.lifecycle = snapshot.lifecycle;
              renderAgentLifecycle(snapshot.lifecycle);
            }).catch(() => { /* Optional metadata does not determine connection health. */ })
              .finally(() => { selection.headerReadPending = false; });
          }
          if (remoteSelection.stream?.streaming) { if (resyncStream) { resyncStream = false; await remoteSelection.stream.resync(); } }
          else await showRemote(remoteSelection);
          refreshRecovered(target, refreshRevision);
          return;
        }
        const id = browsingAgent, revision = navigationRevision;
        const snapshot = await peerRequest(id, 'streams', { action: 'list' });
        if (id !== browsingAgent || revision !== navigationRevision) return;
        peerState = mergeSnapshot(agentSnapshots.get(id) ?? peerState, snapshot); agentSnapshots.set(id, peerState); renderTree();
        if (remoteSelection) await showRemote(remoteSelection);
        refreshRecovered(target, refreshRevision);
      } catch { refreshFailed(target, refreshRevision); } finally { refreshFinished(); }
      return;
    }
    if (!projectId) return;
    const selected = projectId; const selectedRemote = remoteSelection; remoteRefreshing = true;
    try {
      const snapshot = await request(`/api/workspace/projects/${selected}/agents`);
      remoteProjects.set(selected, snapshot);
      if (projectId !== selected) return;
      renderTree(); renderTargets();
      if (selectedRemote && remoteSelection === selectedRemote) {
        const agent = snapshot.agents.find(agent => agent.agentId === selectedRemote.agentId);
        if (agent?.status === 'connected') {
          // Streaming selection: repair from `changes`, never reload the transcript.
          if (selectedRemote.stream?.streaming) { if (resyncStream) { resyncStream = false; await selectedRemote.stream.resync(); } }
          else await showRemote(selectedRemote);
        }
        else { refreshFailed(target, refreshRevision); return; }
      } else if (!streamId && !remoteSelection) renderDashboard();
      refreshRecovered(target, refreshRevision);
    } catch { if (projectId === selected) refreshFailed(target, refreshRevision); }
    finally { refreshFinished(); }
  }
  // Streaming (stream-delta-v1): one bounded GET page, then pushed deltas only.
  // Rendering is coalesced to one frame; no transcript GET while the socket works.
  const streamingEnabled = capabilities['browser-stream-v1'] === 1;
  function startStreaming(selection, page) {
    if (!streamingEnabled || !page.stream?.epoch || page.stale) { selection.stream?.clear(); selection.stream = undefined; return; }
    selection.stream ??= createStreamState({
      fetchChanges: (session, since, epoch) => peerRequest(selection.agentId, 'messages', { action: 'changes', streamId: session, since, epoch }),
      // A reset (moved branch, lost window, new epoch) starts from a fresh page:
      // previously retained pages may belong to an obsolete branch.
      reload: () => { if (remoteSelection !== selection) return; selection.history = undefined; selection.before = undefined; selection.detached = false; return showRemote(selection); },
      onMaintenance: data => {
        if (remoteSelection !== selection || data.operation !== 'compact') return;
        notice(data.status === 'completed' ? 'Kontext kompaktiert.' : data.status === 'failed' ? data.reason === 'provider-refused' ? 'Anbieter lehnt Zusammenfassung ab. Kein automatischer Neuversuch.' : 'Kompaktierung fehlgeschlagen. Verlauf prüfen.' : 'Kontextkompaktierung läuft …');
      },
      onUpdate: () => scheduleStreamRender(selection),
      onError: () => { if (remoteSelection === selection) void showRemote(selection).catch(() => {}); },
    });
    selection.stream.reset(selection.streamId, page);
    // Events that arrived while this page was in flight: the page position was
    // captured before its snapshot, so replay them (duplicates are ignored by seq).
    for (const envelope of selection.recentEvents ?? []) if (envelope.epoch === page.stream.epoch) selection.stream.receive(envelope);
  }
  function scheduleStreamRender(selection) {
    if (selection.renderScheduled) return; selection.renderScheduled = true;
    requestAnimationFrame(() => {
      selection.renderScheduled = false;
      const view = selection.stream?.view; if (remoteSelection !== selection || !view || !selection.conversation) return;
      const activity = view.activity.busy || view.activity.text || view.activity.executions.length ? { text: view.activity.text, textAt: view.activity.textAt, thinking: view.activity.thinking, executions: view.activity.executions, tools: {} } : null;
      const waiting = view.activity.waiting ? { text: view.activity.text, textAt: view.activity.textAt, thinking: view.activity.thinking, executions: view.activity.executions, tools: { [`Waiting: ${view.activity.waiting}`]: 1 } } : activity;
      selection.streamFrame = { view, revision: view.historyRevision };   // lets showRemote tell a live-only frame from a history change
      // Unchanged history (same view, same revision): the same bounded slice as the last frame, not a new copy per delta.
      const slice = selection.streamSlice?.view === view && selection.streamSlice.revision === view.historyRevision ? selection.streamSlice.messages : view.messages.slice(-256);
      selection.streamSlice = { view, revision: view.historyRevision, messages: slice };
      selection.conversation = { ...selection.conversation, commands:view.commands, messages: slice, usage: view.usage ?? selection.conversation.usage, busy: view.activity.busy, ...(view.controlRef !== undefined ? { controlRef: view.controlRef } : {}), activity: waiting, dialogs: view.dialogs.filter(dialog => !dialog.expiresAt || dialog.expiresAt > Date.now()) };
      void showRemote(selection, true).catch(() => {});
    });
  }
  // Receipts of messages sent but not yet in the agent's history stand in the list at the time they were sent.
  function withOutboxReceipts(selection, messages, live) {
    if (selection.detached) return live;
    const previews = outbox.pending(selection.agentId, selection.streamId, messages);
    return previews.length ? [...live, ...previews] : live;
  }
  const shownMessages = (selection, messages, pending) => {
    const receipts = pending ?? withOutboxReceipts(selection, messages, acceptedMessages.get(JSON.stringify(['remote', selection.agentId, selection.streamId])) ?? []);
    messages = outbox.decorate(selection.agentId, selection.streamId, messages);
    const staged = new Set(receipts.map(receipt => receipt.messageId ?? receipt.id));
    messages = messages.filter(message => message.role !== 'user' || !staged.has(message.id));
    const commands = selection.detached ? [] : selection.conversation?.commands;
    if (!selection.detached && selection.liveActivity?.textAt) return withCommands(withLive(chronological([...messages, ...pendingMessages(receipts)]), selection.liveActivity), commands, selection.conversation?.stale || selection.warm);
    const { sorted } = splitReceipts(receipts, selection.detached ? 0 : visibleLiveText(selection.liveText)?.length ?? 0);
    return withCommands(sorted.length ? [...messages, ...pendingMessages(sorted)] : messages, commands, selection.conversation?.stale || selection.warm);
  };
  const submissionLookup = (agentId, streamId, id, mode) => peerRequest(agentId, 'messages', { action: 'submission-status', streamId, id, ...(mode === 'idle' ? { mode } : {}) });
  const checkSubmission = (agentId, streamId, attempt) => resolveSubmission({
    operation: attempt.opId ? () => request('/api/workspace/operations/' + encodeURIComponent(attempt.opId)) : undefined,
    lookup: () => submissionLookup(agentId, streamId, attempt.id, attempt.mode),
  });
  function dispatchMessage(agentId, payload, attempt, receipt) {
    // Record before POST, including on inline retries. A lost ACK can then be
    // resolved even after a page reload or an agent restart.
    const opId = capabilities['browser-commands-v1'] === 1 ? issueOpId(Date.now() + serverOffsetMs) : undefined;
    if (receipt) receipt.opId = opId;
    if (attempt) {
      Object.assign(attempt, { opId, dispatched: true, refused: false });
      sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
    }
    return request(`/api/workspace/agents/${encodeURIComponent(agentId)}/request`, { capability: 'messages', input: payload, opId });
  }
  function updateIdleReceipt(receipt, status) {
    receipt.queued = status === 'queued';
    receipt.unconfirmed = status === 'unknown';
    receipt.refused = status === 'rejected';
    receipt.sending = false;
    receipt.retryable = receipt.unconfirmed || receipt.refused;
    if (status === 'accepted') receipt.deliveryStatus = 'accepted';
  }
  function retainIdleAttempt(project, agentId, streamId, receipt) {
    if (!receipt.payload) return;
    const prefix = `remote:${project}:${agentId}:${streamId}:idle:`;
    const existing = [...attempts].find(([key, value]) => key.startsWith(prefix) && value.id === receipt.id);
    const { previousIds, sentAt, floor, payload } = receipt;
    const value = { ...existing?.[1], id: receipt.id, text: receipt.text, mode: 'idle', queued: true, attachments: payload.attachments, receipt: { previousIds, sentAt, floor } };
    attempts.set(existing?.[0] ?? `${prefix}${receipt.id}`, value);
    sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
  }
  let checkingIdle = false;
  async function checkIdleReceipts() {
    const selection = remoteSelection;
    if (checkingIdle || !selection || document.hidden) return;
    const { agentId, streamId } = selection;
    const key = JSON.stringify(['remote', agentId, streamId]);
    const queued = acceptedMessages.get(key)?.filter(item => item.queued && !item.retrying);
    if (!queued?.length) return;
    checkingIdle = true;
    let changed = false;
    try {
      for (const receipt of queued) {
        if (remoteSelection !== selection) break;
        let result;
        try { result = await submissionLookup(agentId, streamId, receipt.id, 'idle'); } catch { continue; }
        if (!receipt.queued || !['accepted', 'rejected', 'unknown'].includes(result?.status)) continue;
        updateIdleReceipt(receipt, result.status);
        if (result.status === 'accepted') reconcileDelivered(agentId, streamId, receipt);
        changed = true;
      }
    } finally {
      checkingIdle = false;
      if (changed && remoteSelection === selection) { selection.signature = undefined; void showRemote(selection, true).catch(() => {}); }
    }
  }
  setInterval(() => { void checkIdleReceipts(); }, 5000);
  function retryIcon(fn) {
    const control = button('↻', fn);
    control.title = 'Retry message';
    control.setAttribute('aria-label', 'Retry message');
    control.classList.add('message-retry');
    return control;
  }
  async function retryRemoteReceipt(selection, id, control) {
    const { agentId, streamId } = selection;
    if (remoteSelection !== selection || selection.conversation?.readOnly || selection.stale || sending()) return;
    const key = JSON.stringify(['remote', agentId, streamId]);
    const receipt = acceptedMessages.get(key)?.find(item => item.id === id);
    if (!receipt?.retryable || receipt.retrying || (!receipt.unconfirmed && !receipt.refused)) return;
    receipt.retrying = true; control.disabled = true;
    const retryKey = activeDraftKey; sendingDrafts.add(retryKey); send.disabled = true;
    const submittedProject = projectId;
    // Retire only the exact, unchanged draft, never unrelated text typed since.
    const attempt = [...attempts.values()].find(item => item.id === id && !item.liveFallbackStarted);
    receipt.keepDraft = true;
    const redraw = () => { if (remoteSelection === selection) { selection.signature = undefined; void showRemote(selection, true).catch(() => {}); } };
    const previousError = errorBox.textContent;
    try {
      const result = await retrySubmission({ payload: receipt.payload, refused: receipt.refused,
        lookup: () => checkSubmission(agentId, streamId, receipt),
        send: async payload => {
          if (document.body.classList.contains('auth-locked') || remoteSelection !== selection || selection.conversation?.readOnly || selection.stale || receipt.observedStatus) throw Error('Chat changed. The message was not resent.');
          // Once a new send starts, the old refusal no longer proves anything about its outcome.
          receipt.refused = false;
          try { return await dispatchMessage(agentId, payload, attempt, receipt); }
          catch (error) { receipt.refused = definiteRefusal(error); throw error; }
        },
      });
      if (result?.refused) { receipt.refused = true; throw Error(SEND_REFUSALS[result.refused] ?? SEND_REFUSALS.rejected); }
      if (result?.queued === true) { updateIdleReceipt(receipt, 'queued'); retainIdleAttempt(submittedProject, agentId, streamId, receipt); return; }
      if (result?.accepted !== true) throw Error('Delivery is still unconfirmed.');
      applyDeliveryReceipt(receipt, result);
      if (attempt && remoteSelection === selection && receipt.draftRevision === versionOf(retryKey).edit && withReply(input.value.trim(), reply) === receipt.text) {
        clearSentDraft(retryKey, input.value.trim());
        const images = new Set((attempt.imageDraftIdentity ?? '').split(':'));
        for (const image of mediaDrafts.list(retryKey)) if (images.has(image.id)) mediaDrafts.remove(retryKey, image.id);
      }
      reconcileDelivered(agentId, streamId, receipt);
      if (remoteSelection === selection && errorBox.textContent === previousError) notice('');
    } finally {
      sendingDrafts.delete(retryKey); receipt.retrying = false; receipt.sending = false; control.disabled = false;
      if (activeDraftKey === retryKey) renderTargets();
      redraw();
      if (attempt && receipt.refused) { attempt.refused = true; sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); }
    }
  }
  const definiteRefusal = error => error?.code === 'PRE_DELIVERY_REJECTED' || ((error?.status === 409 || error?.status === undefined) && (error?.message === 'Input was not delivered.' || error?.message === 'Input was not delivered. Wait for the external order to settle, or stop it, before sending an operator follow-up.'));
  function applyDeliveryReceipt(receipt, delivery, { authoritative = false } = {}) {
    receipt.sending = false;
    receipt.queued = false;
    receipt.unconfirmed = false;
    receipt.retryable = false;
    receipt.refused = false;
    if (typeof delivery?.messageId === 'string') receipt.messageId = delivery.messageId;
    if (authoritative) receipt.observedStatus = true;
    if ((authoritative || !receipt.observedStatus) && messageStatusBadge(delivery?.deliveryStatus)) receipt.deliveryStatus = delivery.deliveryStatus;
    receipt.deliveryStatus ??= 'accepted';
  }
  function pendingRow(message, selection) {
    const row = node('article', undefined, 'message user ui-chat-message pending-receipt'); row.dataset.pending = 'true';
    const parts = splitReply(message.text);
    if (parts.quote) { const quote = node('button', undefined, 'message-quote'); quote.type = 'button'; quote.setAttribute('aria-expanded', 'false'); quote.append(node('span', parts.quote, 'message-quote-text')); row.append(quote); }
    if (parts.body) row.append(node('p', parts.body));
    const { previews, status } = message.pendingReceipt;
    if (previews?.length) { const pictures = node('div', undefined, 'tui-receipt-images'); for (const preview of previews) { const image = node('img'); image.src = preview.url; image.alt = preview.name; pictures.append(image); } row.append(pictures); }
    row.append(renderMessageStatus(status));
    if (message.pendingReceipt.outbox) row.setAttribute('aria-live', 'polite');
    if (message.pendingReceipt.retryable) {
      const retry = retryIcon(() => retryRemoteReceipt(selection, message.pendingReceipt.id, retry));
      retry.disabled = message.pendingReceipt.retrying || selection.stale === true || selection.conversation?.readOnly === true;
      row.append(retry);
    }
    return row;
  }
  async function showRemote(selection, cached = false, warmPage, receiptOnly = false) {
    const revision = receiptOnly ? selection.revision : (selection.revision = (selection.revision ?? 0) + 1);
    const cacheKey = `${selection.agentId}:${selection.streamId}`;
    // First open of a chat in this tab: paint the last known page right away, then
    // let the authoritative read below replace it (stale-while-revalidate).
    if (!cached && !selection.conversation && !selection.painted) {
      selection.painted = true;
      const warm = chatCache.get(cacheKey);
      if (warm) { selection.warm = true; try { await showRemote(selection, true, warm); } finally { selection.warm = false; } if (remoteSelection !== selection) return; selection.signature = undefined; selection.stream?.clear?.(); selection.history = undefined; selection.before = undefined; selection.revision = revision; }
    }
    const modelRevision = selection.modelRevision ?? 0;
    // Energy: a stream frame that changed only LIVE state (verified: the same stream view at the same history revision as the frame painted
    // last, the same retained window) reuses that history and its display order as they are: no copy, merge, sort or comparison of the history.
    // Real reads (snapshots), warm pages and every other redraw keep the full path.
    const frame = cached && !warmPage ? selection.streamFrame : undefined;
    selection.streamFrame = undefined;
    const painted = selection.paintedHistory;
    const pureLive = !!frame && !!painted && painted.view === frame.view && painted.revision === frame.revision && painted.history === selection.history && painted.detached === !!selection.detached;
    const conversation = pureLive ? { ...selection.conversation } : cached && (selection.conversation || warmPage) ? { ...(warmPage ?? selection.conversation), messages: [...(warmPage ?? selection.conversation).messages] } : await peerRequest(selection.agentId, 'messages', { action: 'read', streamId: selection.streamId });
    if (remoteSelection !== selection || selection.revision !== revision) return;
    if (modelRevision !== (selection.modelRevision ?? 0)) conversation.usage = { ...conversation.usage, ...selection.confirmedModelUsage };
    if (!cached) chatCache.set(cacheKey, conversation);
    if (!cached) startStreaming(selection, conversation);
    selection.conversation = conversation;
    voiceConversation.refresh();
    if (!cached && conversation.lifecycle) {
      const previous = agentSnapshots.get(selection.agentId);
      if (previous) agentSnapshots.set(selection.agentId, { ...previous, lifecycle: conversation.lifecycle });
    }
    const agent = remoteProjects.get(projectId)?.agents.find(agent => agent.agentId === selection.agentId) ?? agentRoster.find(agent => agent.id === selection.agentId);
    const knownTitle = agentSnapshots.get(selection.agentId)?.streams?.find(stream => stream.id === selection.streamId)?.title;
    setText(headingText, knownTitle || conversation.title || '');
    if (/^(Target unavailable;|Agent refresh failed;)/.test(errorBox.textContent)) notice('');
    if (!cached || !selection.connectionInitialized) {
      connection(!conversation.stale && !conversation.readOnly, conversation.readOnly && !conversation.stale ? 'Saved history · no live owner connected' : '');
      selection.connectionInitialized = true;
    }
    renderAgentLifecycle(conversation.lifecycle ?? agentSnapshots.get(selection.agentId)?.lifecycle);
    selection.stale = conversation.stale === true;
    const isPi = canControlTurn(agent?.features);
    const runControl = agent?.features?.includes('run-control-v1') || agent?.features?.includes('generation-control-v1');
    write(piMode, 'hidden', !isPi); write(piStop, 'hidden', !isPi);
    const deliveryFeatures = agentSnapshots.get(selection.agentId)?.features ?? agent?.features;
    piMode.setOptions(deliveryModeOptions(deliveryFeatures));
    write(input, 'disabled', conversation.readOnly === true); write(send, 'disabled', sending() || creatingModelChat || !!selection.modelPending || conversation.readOnly === true || (selection.stale && !canQueueOffline(selection)));
    resumeBar.show(conversation.readOnly === true && !conversation.stale && (agentSnapshots.get(selection.agentId)?.features ?? agentRoster.find(item => item.id === selection.agentId)?.features ?? []).includes(RESUME_FEATURE) && String(selection.streamId).startsWith('disk_'), { agentId: selection.agentId, streamId: selection.streamId });
    write(chatContext, 'hidden', false);
    const canPick = !conversation.readOnly && controls.canPickModel(selection.agentId);
    const pickModel = canPick ? button => openModelPicker(button, {
      load: () => controls.models(selection.agentId, selection.streamId),
      apply: async choice => {
        selection.modelPending = true;
        if (remoteSelection === selection) send.disabled = true;
        try {
          const result = await controls.chooseModel(selection.agentId, selection.streamId, choice);
          if (result?.current) {
            selection.modelRevision = (selection.modelRevision ?? 0) + 1;
            selection.confirmedModelUsage = { model: result.current.model, thinkingLevel: result.current.thinking };
            const usage = { ...(selection.conversation?.usage ?? {}), ...selection.confirmedModelUsage };
            if (selection.stream?.view) selection.stream.view.usage = usage;
            selection.conversation = { ...selection.conversation, usage };
            chatCache.set(cacheKey, selection.conversation);
            if (remoteSelection === selection) { const trigger = meterSlot.querySelector('[data-model-picker]'); if (trigger) trigger.textContent = `${usage.model ?? 'Choose model'}${usage.thinkingLevel ? ` · ${usage.thinkingLevel}` : ''}`; }
          }
          return result;
        } finally {
          selection.modelPending = false;
          if (remoteSelection === selection) send.disabled = sending() || creatingModelChat || selection.stale === true || selection.conversation?.readOnly === true;
        }
      },
    }) : undefined;
    // Keep the actual anchor connected while streaming updates repaint the header (and build nothing when the meter is unchanged).
    paintMeter(conversation.usage, pickModel, cacheKey);
    // Agent identity stays fixed; work/busy state belongs to the composer and work view.
    // Never overwrite it from polling or stream renders.

    const usingMessageActions = body.querySelector('.message-actions:hover, .ui-chat-message[data-selected], .message-actions:focus-within');
    const nearBottom = !usingMessageActions && body.scrollHeight - body.scrollTop - body.clientHeight <= 8;
    const oldScrollTop = body.scrollTop;
    const expanded = new Set([...body.querySelectorAll('details[open][data-disclosure-id]')].map(item => item.dataset.disclosureId));
    // Retained history is bounded (history-window.js). While the user browses
    // an older detached window, live pages are not merged across the gap.
    if (pureLive) {
      conversation.messages = painted.shown; conversation.before = selection.before;
    } else {
    if (selection.history && selection.detached) {
      conversation.messages = selection.history; conversation.before = selection.before;
    } else if (selection.history) {
      const bounded = appendNewer(selection.history, selection.before, conversation.messages);
      conversation.messages = bounded.history; conversation.before = bounded.before;
    }
    selection.history = conversation.messages; // append order (cursor and cuts depend on it)
    // The outline of the whole chat is read when the chat is opened (and again on a real re-read after a minute). Live streaming never
    // fetches it: messages sent meanwhile are merged into the rail from what is loaded (mergeOutline).
    if (!cached && !warmPage && (!selection.outlineAt || Date.now() - selection.outlineAt > 60000)) loadOutline(selection);
    conversation.messages = chronological(conversation.messages); // display order
    }
    selection.before = conversation.before;
    const receiptKey = JSON.stringify(['remote', selection.agentId, selection.streamId]);
    let accepted = acceptedMessages.get(receiptKey);
    if (!accepted) {
      const prefix = `remote:${projectId}:${selection.agentId}:${selection.streamId}:idle:`;
      accepted = [...(storedReceipts.get(receiptKey) ?? []), ...[...attempts].filter(([key, attempt]) => key.startsWith(prefix) && attempt.queued === true).map(([, attempt]) => ({
        id: attempt.id, text: attempt.text, mode: 'idle', queued: true, previousIds: [], ...(attempt.receipt ?? {}),
        payload: { action: 'send', streamId: selection.streamId, id: attempt.id, text: attempt.text, mode: 'idle', ...(attempt.attachments?.length ? { attachments: attempt.attachments } : {}) },
      }))];
    }
    if (!receiptOnly && !warmPage && !conversation.stale && Array.isArray(conversation.submissionStatuses)) {
      const updates = new Map(conversation.submissionStatuses.filter(item => item && messageStatusBadge(item.status)).map(item => [item.id, item]));
      for (const receipt of accepted) if (updates.has(receipt.id)) {
        const update = updates.get(receipt.id);
        applyDeliveryReceipt(receipt, { deliveryStatus: update.status, messageId: update.messageId }, { authoritative: true });
      }
    }
    // A queued receipt must first leave the queue (or match its exact ID):
    // another identical message in the transcript is not proof of dispatch.
    const blocked = receipt => (receipt.refused || receipt.queued) && !conversation.messages.some(message =>
      message.role === 'user' && message.id === (receipt.messageId ?? receipt.id) && message.accepted !== false);
    const { pending: unsettled, delivered } = settleReceipts(accepted.filter(receipt => !blocked(receipt)), selection.history ?? [], { authoritative: !receiptOnly && !warmPage && !conversation.stale });
    const pendingLive = [...unsettled, ...accepted.filter(blocked)];
    // The agent's history contains these exact submissions: delivered even if the HTTP
    // answer failed. Drop the unresolved attempt and draft so the composer does not
    // keep (and re-offer) a message that is already in the chat.
    for (const receipt of delivered) { receipt.observedStatus = true; reconcileDelivered(selection.agentId, selection.streamId, receipt); for (const preview of receipt.previews ?? []) URL.revokeObjectURL(preview.url); }
    if (!receiptOnly && !warmPage && !conversation.stale) {
      acceptedMessages.set(receiptKey, pendingLive);
      if (storedReceipts.has(receiptKey) || pendingLive.some(row => row.retainStatus)) cacheStatusReceipts(receiptKey, pendingLive);
    }
    const pendingAccepted = withOutboxReceipts(selection, conversation.messages, pendingLive);
    if (!outboxStatus.hidden && !pureLive) renderOutboxStatus();
    // (A live-only frame names its unchanged history by the revision it was painted with instead of serialising it again.)
    const signature = JSON.stringify([pureLive ? { ...conversation, messages: `history:${painted.revision}` } : conversation, pendingAccepted]);
    if (selection.signature !== signature) {
      selection.signature = signature;
      const fragment = document.createDocumentFragment();
      for (const question of (conversation.dialogs ?? []).filter(item => ['select', 'confirm', 'input', 'editor'].includes(item?.method))) { // only what can be answered: notifications and status lines never become empty question cards
        const neutralDialog = (agentSnapshots.get(selection.agentId)?.features ?? agentRoster.find(agent => agent.id === selection.agentId)?.features)?.includes('dialog-answer-v1');
        const field = node('fieldset', undefined, 'ui-question-card'); field.append(node('legend', question.title ?? (neutralDialog ? 'Agent question' : 'PI question')));
        if (question.message) field.append(node('p', question.message, 'ui-question-message'));
        const answer = async value => {
          await peerRequest(selection.agentId, ...dialogAnswerRequest(agentSnapshots.get(selection.agentId)?.features ?? agentRoster.find(agent => agent.id === selection.agentId)?.features, selection.streamId, question, value));
          await showRemote(selection);
        };
        if (question.method === 'confirm') field.append(button('Confirm', () => answer({ confirmed: true })), button('Decline', () => answer({ confirmed: false })));
        else if (question.method === 'select') for (const value of question.options ?? []) field.append(button(value, () => answer({ value })));
        else { const editor = node('textarea'); editor.value = question.prefill ?? ''; editor.placeholder = question.placeholder ?? ''; editor.setAttribute('aria-label', question.title ?? (neutralDialog ? 'Answer agent' : 'Answer PI')); field.append(editor, button(neutralDialog ? 'Answer agent' : 'Answer PI', () => answer({ value: editor.value }))); }
        field.append(button('Cancel question', () => answer({ cancelled: true }))); fragment.append(field);
      }
      // openui blocks in this conversation talk to THIS agent only (read at mount, synchronously inside markdown()).
      const renderMessage = message => { if (message.commandStatus) return renderCommand(message); if (message.pendingReceipt) return pendingRow(message, selection); const row = withDashboardContext({ agentId: selection.agentId, streamId: selection.streamId, request: (capability, input) => peerRequest(selection.agentId, capability, input), startChat: task => startTaskChat(selection, task), sendMessage: text => sendChatMessage(selection, text) }, () => renderChatMessage(message, expanded, chatMarkdown, message.live ? ['reply', 'copy'] : actionsFor(agentSnapshots.get(selection.agentId)?.features ?? agentRoster.find(item => item.id === selection.agentId)?.features))); hydrateImages(row, imageLoader, { agentId: selection.agentId, streamId: selection.streamId }); return row; };
      const loadEarlier = async () => {
        if (!selection.before || selection.loadingEarlier) return;
        selection.loadingEarlier = true;
        try {
        const previous = await peerRequest(selection.agentId, 'messages', { action: 'read', streamId: selection.streamId, before: selection.before });
        if (remoteSelection !== selection) return;
        const bounded = prependOlder(selection.history, previous);
        selection.history = bounded.history; selection.before = bounded.before;
        if (bounded.detached && !selection.detached) { selection.detached = true; selection.signature = undefined; await showRemote(selection, true); return; }
        selection.viewport.update(shownMessages(selection, chronological(selection.history))); rail.refresh(), pinned.refresh();
        if (!selection.detached) stage.update(withLive(chronological(selection.history), selection.liveActivity), stageChat(selection));
        if (selection.earlier) selection.earlier.hidden = !selection.before;
        } catch (error) { notice(error.message); }
        finally { selection.loadingEarlier = false; }
      };
      selection.loadEarlier = loadEarlier;
      // The same button across refreshes of this chat (a stream frame must not replace a button under the pointer or in focus).
      const earlier = conversation.before ? (selection.earlier ??= button('Load earlier messages', () => selection.loadEarlier())) : null;
      if (earlier && earlier.hidden) earlier.hidden = false;
      if (!selection.viewport) selection.viewport = createHistoryViewport({ render: renderMessage, scroller: body, onEarlier: loadEarlier, guard: { holds, defer } });
      if (earlier) fragment.append(earlier);
      // Do not detach the history while streaming: a hovered/focused message
      // toolbar must stay attached until the operator finishes using it.
      const viewportSlot = document.createComment('history');
      fragment.append(viewportSlot);
      if (selection.detached) fragment.append(selection.jumpLatest ??= button('Jump to latest messages', () => jumpToLatest(selection)));
      // Chronology: a message sent while the agent works is queued behind the live
      // thinking/tool/text already on screen (steer lands after the running tool).
      // Live rows are replaced on every delta; a row the reader is selecting (to copy it) stays and is repainted once the selection ends.
      // A live row whose content did not change (thinking while the answer grows, an earlier part of the answer) is kept as it is: no new markdown, no new nodes.
      const keepRow = current => { const keep = document.createComment('live'); keep.keep = current; return keep; };
      const liveRow = (key, make, content) => { const current = [...body.children].find(child => child.dataset?.live === key); if (current && holds(current)) { held = true; return keepRow(current); } if (current && content !== undefined && current.liveContent === content) return keepRow(current); const row = make(); row.dataset.live = key; row.liveContent = content; return row; };
      let held = false;
      if (conversation.activity?.thinking) fragment.append(liveRow('thinking', () => renderLiveThinking(conversation.activity.thinking, expanded), conversation.activity.thinking));
      // Running tool calls are NOT drawn in the chat: they belong to the Agents panel (the chat holds what a person reads).
      const liveText = conversation.activity ? visibleLiveText(conversation.activity.text) ?? '' : '';
      selection.liveActivity = conversation.activity;
      selection.liveText = conversation.activity?.text;
      let liveIndex = 0;
      if (!selection.detached && !conversation.activity?.textAt) for (const part of liveRows(liveText, splitReceipts(pendingAccepted ?? acceptedMessages.get(JSON.stringify(['remote', selection.agentId, selection.streamId])) ?? [], liveText.length).afterLive)) {
        if (part.receipt) { fragment.append(pendingRow(pendingMessages([part.receipt])[0], selection)); continue; }
        fragment.append(liveRow(`text:${liveIndex++}`, () => { const row = node('article', undefined, 'message assistant ui-chat-message bubble'); row.append(chatMarkdown(part.text)); return row; }, part.text));
      }
      // A live row that is gone from the new state (the answer moved into the history, the turn ended) but is still being selected stays until the selection ends.
      const keptLive = new Set([...fragment.childNodes].map(child => child.keep ?? child));
      for (const child of [...body.children]) if (child.dataset?.live && !keptLive.has(child) && holds(child)) { held = true; const keep = document.createComment('live'); keep.keep = child; fragment.append(keep); }
      if (held) defer(`live:${selection.agentId}:${selection.streamId}`, () => [...body.children].some(child => child.dataset?.live && holds(child)), () => { if (remoteSelection === selection) { selection.signature = undefined; void showRemote(selection, true).catch(() => {}); } });
      if (conversation.activity) {
        const line = node('p', Object.entries(conversation.activity.tools ?? {}).filter(([, count]) => count).map(([name, count]) => `${name} ×${count}`).join(' · ') || 'Target is working…', 'workspace-context tui-working');
        const working = [...body.children].find(child => child.classList?.contains('tui-working'));   // the same line stays (no new node per frame)
        fragment.append(working?.textContent === line.textContent ? keepRow(working) : line);
      }
      // Stale nodes go first: a kept (selected) row must never be moved past them, because moving a node in the DOM drops the selection in it.
      const wanted = new Set([...fragment.childNodes].map(child => child === viewportSlot ? selection.viewport.element : child.keep ?? child));
      for (const child of [...body.childNodes]) if (!wanted.has(child)) child.remove();
      let nextChild = body.firstChild;
      for (const child of [...fragment.childNodes]) {
        const desired = child === viewportSlot ? selection.viewport.element : child.keep ?? child; // a held live row is never detached (that would drop the selection)
        if (desired !== nextChild) body.insertBefore(desired, nextChild);
        nextChild = desired.nextSibling;
      }
      while (nextChild) { const stale = nextChild; nextChild = nextChild.nextSibling; stale.remove(); }
      // New history can change scrollTop; restore position only after the
      // rows were measured, otherwise estimates land the view in the middle.
      // A stream frame usually changes only the live rows below the history: then the history rows are neither measured nor moved again
      // (update() reports that nothing changed), and a reader at the end just stays at the end.
      // A live-only frame without receipts in flight and with the same live shape (live answer in the list or not, at the same time) skips the
      // history: only the live answer row is redrawn (updateLive), or nothing when the live text is drawn below the history. Otherwise: full update.
      const listed = !selection.detached && selection.liveActivity?.textAt ? liveMessage(selection.liveActivity) : null;
      const liveKey = `${selection.liveActivity?.textAt ?? ''}:${!!listed}:${pendingAccepted.length}:${JSON.stringify(conversation.commands ?? [])}:${!!conversation.stale}:${!!selection.warm}`;
      const liveOnly = pureLive && !pendingAccepted.length && painted.liveKey === liveKey;
      let moved = liveOnly ? listed ? selection.viewport.updateLive(listed) : false : undefined;
      if (moved === undefined) moved = selection.viewport.update(shownMessages(selection, conversation.messages, pendingAccepted)) !== false;
      selection.paintedHistory = frame ? { view: frame.view, revision: frame.revision, history: selection.history, shown: conversation.messages, detached: !!selection.detached, liveKey } : undefined;
      if (moved) rail.refresh(), pinned.refresh();
      if (!selection.detached) stage.update(withLive(conversation.messages, selection.liveActivity), stageChat(selection));
      if (nearBottom) moved ? selection.viewport.scrollToEnd() : selection.viewport.followEnd();
      else { if (body.scrollTop !== oldScrollTop) body.scrollTop = oldScrollTop; if (moved) selection.viewport.refresh(); }
    }
    if (!receiptOnly && conversation.unread && agent?.features?.includes('read-markers')) await peerRequest(selection.agentId, 'messages', { action: 'mark-read', streamId: selection.streamId });
  }
  async function jumpToLatest(selection) { selection.history = undefined; selection.before = undefined; selection.detached = false; selection.signature = undefined; await showRemote(selection); selection.viewport?.scrollToEnd(); queueToEnd(); }
  // After a send the chat is NOT opened anew: a new selection rebuilds the history view (scroll position gone, the view lands on an
  // older message), forgets the outline (the rail shrinks to the loaded messages) and re-reads everything. The open chat is re-read in
  // place and the reader who just sent goes to the end, where the answer arrives.
  // The create response is enough to open the chat. Sidebar and transcript
  // refresh are independent of each other and of the delivery acknowledgement.
  function openCreatedChat(agentId, stream) {
    const previous = agentSnapshots.get(agentId) ?? peerState;
    const projection = mergeSnapshot(previous, { streams: [stream, ...(previous?.streams ?? []).filter(row => row.id !== stream.id)] });
    agentSnapshots.set(agentId, projection);
    const opening = selectRemote(agentId, stream.id, stream);
    const revision = navigationRevision;
    void opening.catch(() => refreshFailed(JSON.stringify([agentId, stream.projectId, stream.id]), revision));
    void peerRequest(agentId, 'streams', { action: 'list' }).then(snapshot => {
      if (navigationRevision !== revision || !snapshot.streams?.some(item => item.id === stream.id)) return;
      peerState = mergeSnapshot(agentSnapshots.get(agentId), snapshot);
      agentSnapshots.set(agentId, peerState); renderTree();
    }).catch(() => { /* Keep the authoritative create result until the next refresh. */ });
  }
  async function reopenAfterSend(agentId, id) {
    const selection = remoteSelection;
    if (!selection || selection.agentId !== agentId || selection.streamId !== id || !selection.viewport) { await selectRemote(agentId, id); return; }
    if (selection.detached) { selection.history = undefined; selection.before = undefined; selection.detached = false; }
    selection.signature = undefined; renderTree();
    await showRemote(selection);
    if (remoteSelection === selection) { selection.viewport?.scrollToEnd(); input.focus(); }
  }
  // A dashboard button starts a task in a NEW chat of the same agent: same project and folder, the task is the first message,
  // and the new chat opens. A retry of one click reuses its identities, so a lost answer never creates a second chat.
  const taskAttempts = new Map();
  // The dashboard's own agent: same folder and project as the chat the dashboard is in.
  /** The agent's own working directory as it reports it ('' when unknown). */
  async function agentDefaultCwd(agentId, features) {
    const known = folderDefaults.get(agentId);
    if (typeof known === 'string') return known;
    try { const result = await peerRequest(agentId, ...directoryRequest(features)); return typeof result?.defaultCwd === 'string' ? result.defaultCwd : ''; }
    catch { return ''; }
  }
  async function startLocalTaskChat(source, { prompt, title }) {
    const key = JSON.stringify(['local', source.id, prompt]);
    const attempt = taskAttempts.get(key) ?? { creationKey: crypto.randomUUID(), messageId: crypto.randomUUID() };
    taskAttempts.set(key, attempt);
    const stream = await request('/api/workspace/streams', { projectId: source.projectId ?? null, title, idempotencyKey: attempt.creationKey, ...(source.cwd ? { cwd: source.cwd } : {}) });
    await request(`/api/workspace/streams/${stream.id}/messages`, { id: attempt.messageId, text: prompt });
    taskAttempts.delete(key);
    await refresh(); await selectStream(stream.id);
    return true;
  }
  async function startTaskChat(selection, task) {
    // A dashboard button has no other place to report a refusal: say it instead of doing nothing.
    try { return await startRemoteTaskChat(selection, task); }
    catch (error) { notice(`The new chat could not be started: ${error?.message || 'the agent refused it'}`); throw error; }
  }
  async function startRemoteTaskChat(selection, { prompt, title }) {
    const agentId = selection.agentId, features = agentRoster.find(agent => agent.id === agentId)?.features ?? agentSnapshots.get(agentId)?.features ?? [];
    if (!features.includes('idempotent-stream-create')) throw Error('This agent cannot start chats from a dashboard yet.');
    const source = agentSnapshots.get(agentId)?.streams?.find(stream => stream.id === selection.streamId);
    const sourceProject = source?.projectId ?? undefined, sourceCwd = selection.conversation?.cwd ?? source?.cwd;
    const key = JSON.stringify([agentId, selection.streamId, prompt]);
    const attempt = taskAttempts.get(key) ?? { creationKey: crypto.randomUUID(), messageId: crypto.randomUUID() };
    taskAttempts.set(key, attempt);
    // The folder is decided ONCE per attempt (an uncertain create is retried with the same payload).
    // A chat in the agent's OWN working directory is not an explicit folder choice: the agent refuses explicit
    // folders outside its shared roots, but always runs a chat without one in that default directory.
    if (!('cwd' in attempt)) attempt.cwd = sourceCwd && canChooseDirectory(features) && !sourceProject && sourceCwd !== await agentDefaultCwd(agentId, features) ? sourceCwd : '';
    const cwd = attempt.cwd;
    const stream = await startupRequest(agentId, { action: 'create', projectId: sourceProject ?? null, title, idempotencyKey: attempt.creationKey, ...(cwd ? { cwd } : {}) });
    await peerRequest(agentId, 'messages', { action: 'send', streamId: stream.id, id: attempt.messageId, text: prompt });
    taskAttempts.delete(key);
    await showAgentStreams(agentId); await selectRemote(agentId, stream.id);
    return true;
  }
  // `@ToAssistant` in a dashboard: one message into the chat the dashboard is shown in (not a new chat).
  // Each click is its own message; the id makes a transport retry of that click idempotent.
  async function sendLocalChatMessage(source, text) {
    await request(`/api/workspace/streams/${source.id}/messages`, { id: crypto.randomUUID(), text });
    if (streamId === source.id) await refresh();
    return true;
  }
  async function sendChatMessage(selection, text) {
    await peerRequest(selection.agentId, 'messages', { action: 'send', streamId: selection.streamId, id: crypto.randomUUID(), text });
    if (remoteSelection?.agentId === selection.agentId && remoteSelection.streamId === selection.streamId) {
      remoteSelection.signature = undefined;
      void showRemote(remoteSelection, true).catch(() => {});
    }
    return true;
  }
  async function selectRemote(agentId, id, created) {
    connectionStatus.hidden = true;
    clearLocalHistory();
    management = false; navigationRevision++;
    peerState = agentSnapshots.get(agentId);
    projectId = peerState?.streams?.find(s => s.id === id)?.projectId;
    remoteSelection?.viewport?.destroy();
    streamId = undefined; browsingAgent = agentId; remoteSelection = { agentId, streamId: id }; navigation.show({ kind: 'chat', agent: agentId, id }); renderTree(); renderTargets();
    workPanel.open(`${agentId}\u0000${id}`);
    refreshOutbox();
    const selected = remoteSelection;
    // A just-created chat has a known, empty initial page. Render the first
    // prompt (and any refusal) even when the history read never answers.
    if (created) {
      await showRemote(selected, true, { ...created, messages: [] });
      if (remoteSelection !== selected) return;
    }
    await showRemote(selected); if (selected === remoteSelection) input.focus();
  }
  if (capabilities['browser-live-v1'] === 1) {
    const socketURL = new URL('/api/workspace/live', location.href); socketURL.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let invalidating = false, changedAgain = false;
    const synchronize = async (event = {}) => {
      if (event.resync || event.transport === 'fallback') { invalidateRoster(); refreshOutbox(); }
      // Streaming selection: deltas arrive on the socket and are never re-read.
      // With a negotiated stream, invalidations are only sent when an event
      // could not be delivered (or the roster changed). Each one is repaired by
      // a bounded `changes?since` read, never by a transcript reload.
      resyncStream = true;
      if (invalidating) { changedAgain = true; return; }
      invalidating = true;
      try { do { changedAgain = false; await refreshRemote(); } while (changedAgain && visible); }
      finally { invalidating = false; }
    };
    const onEvent = frame => {
      if (frame.envelope?.kind === 'command.status' && commandLabel(frame.envelope.data)) {
        const stream = agentSnapshots.get(frame.agentId)?.streams?.find(item => item.id === frame.envelope.session);
        if (stream && (stream.command?.runId !== frame.envelope.data.runId || stream.command.seq < frame.envelope.data.seq)) {
          stream.command = frame.envelope.data;
          renderTree();
        }
      }
      const selection = remoteSelection;
      if (!selection || frame.agentId !== selection.agentId || frame.envelope.session !== selection.streamId) {
        if (frame.agentId && frame.envelope?.session && !(selection && frame.agentId === selection.agentId && frame.envelope.session === selection.streamId)) refreshCachedChat(frame.agentId, frame.envelope.session);
        return;
      }
      // Bounded replay buffer for pages still in flight (see startStreaming).
      const recent = selection.recentEvents ??= [];
      recent.push(frame.envelope); if (recent.length > 256) recent.splice(0, recent.length - 256);
      selection.stream?.receive(frame.envelope);
    };
    transport = createLiveTransport({ socketURL: socketURL.href, revisionURL: '/api/workspace/revision', onChange: synchronize, onEvent, onRoster: invalidateRoster, onChatStatus: outbox.receive, onAck: workspace.onAck, onClose: workspace.onClose });
    transport.start();
    window.addEventListener('pagehide', () => transport.stop());
    window.addEventListener('pageshow', () => transport.start());
  } else setInterval(() => { if (!document.hidden) void refreshRemote(); }, 5000);
  // Host version/update state changes even when no conversation event is emitted.
  // Streaming chats refresh metadata only, never their transcript or accepted work.
  if (capabilities['browser-live-v1'] === 1) setInterval(() => { if (!document.hidden && remoteSelection?.stream?.streaming) void refreshRemote(); }, 15000);
  // Defaults are read once per draft, then revalidated on user interaction or returning to the tab, not on a timer.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || management || remoteSelection || streamId || !browsingAgent) return;
    const destination = newChatDestination();
    const agent = agentRoster.find(item => item.id === browsingAgent);
    const cwd = !destination && agent && canChooseDirectory(agent.features) ? newChatCwd(browsingAgent) : '';
    void newChatModels.get(JSON.stringify([browsingAgent, destination, cwd]))?.refreshDefaults?.();
  });
  setInterval(() => { if (!document.hidden) tickElapsed(body); }, 1000);
  function render() {
    renderTree(); if (management) return; renderTargets();
    if (remoteSelection) run(() => showRemote(remoteSelection))();
    else if (browsingAgent) run(() => showAgentStreams(browsingAgent))();
    else if (streamId) {
      const id = streamId, revision = navigationRevision;
      run(async () => { const conversation = await request(`/api/workspace/streams/${id}`); if (navigationRevision === revision && streamId === id && !browsingAgent) renderConversation(conversation); })();
    } else renderDashboard();
  }
  async function selectProject(id) { management = false; navigationRevision++; projectId = id; streamId = undefined; clearRemote(); navigation.show({ kind: 'project', agent: browsingAgent ?? 'local', id }); renderTree(); renderTargets(); renderDashboard(); beginEvents(); input.focus(); if (!browsingAgent) void refreshRemote(); }
  async function selectStream(id) {
    if (unifiedLocal) return selectRemote('local', id);
    management = false; navigationRevision++;
    const stream = state.streams.find(s => s.id === id); if (!stream) return;
    projectId = stream.projectId; streamId = id; clearRemote(); browsingAgent = undefined; peerState = undefined; navigation.show({ kind: 'chat', agent: 'local', id }); render(); beginEvents(); workPanel.open(`local\u0000${id}`); input.focus();
  }
  function popup(event, items) {
    const anchor = event?.target?.closest('button') ?? event?.target;
    openActionMenu(anchor, items, error => notice(error.message), event?.type === 'contextmenu' ? { x: event.clientX, y: event.clientY } : undefined);
  }
  function dialog(title, build) {
    return openWorkspaceDialog(title, build);
  }
  function field(form, label, value = '', type = 'text') {
    const wrapper = node('label', label); const e = node('input'); e.type = type; e.value = value; wrapper.append(e); form.append(wrapper); return e;
  }
  function formDialog(title, build) {
    return dialog(title, d => { const form = node('form'); d.append(form); const save = build(form, d); const submit = node('button', 'Save'); submit.type = 'submit'; form.append(submit); form.onsubmit = event => { event.preventDefault(); if (submit.disabled) return; submit.disabled = true; run(async () => { try { await save(); } finally { submit.disabled = false; } })(); }; });
  }
  function chooseDirectory(done) {
    const d = dialog('Server directories', d => { d.append(node('p', 'Only operator-allowed server roots are shown. This does not grant project-code trust.')); });
    const list = node('div'); d.append(list);
    async function show(path) {
      const response = await request(`/api/workspace/files${path ? `?path=${encodeURIComponent(path)}` : ''}`);
      list.replaceChildren();
      if (response.roots) for (const root of response.roots) list.append(button(root, () => show(root)));
      else {
        list.append(node('p', response.directory), button('Use this directory', () => { done(response.directory); d.close(); }));
        if (response.parent) list.append(button('↑ Parent', () => show(response.parent)));
        for (const entry of response.entries) list.append(button(entry.name + '/', () => show(entry.path)));
      }
    }
    run(() => show())();
  }
  function projectDialog(parentId = null) {
    formDialog('New project', (form, d) => {
      const name = field(form, 'Project name'); name.required = true;
      const cwd = field(form, 'Primary server directory'); cwd.required = true;
      form.append(button('Choose directory…', () => chooseDirectory(p => { cwd.value = p; })));
      const additional = field(form, 'Additional directories (one per line)');
      const repositories = new Set();
      if (capabilities['git-catalog'] === 1) form.append(button('Choose Git repositories…', () => gitPicker((entry, primary) => {
        if (!entry.directory) { notice('This repository has no operator-configured local checkout. Configure a checkout mapping before using it as execution context.'); return; }
        repositories.add(entry.directory);
        additional.value = [...new Set([...additional.value.split('\n').filter(Boolean), entry.directory])].join('\n');
        if (primary) cwd.value = entry.directory;
      })));
      return async () => { const project = await request('/api/workspace/projects', { title: name.value, cwd: cwd.value, parentId, directories: additional.value.split('\n').filter(Boolean), repositories: [...repositories] }); d.close(); await refresh(); await selectProject(project.id); };
    });
  }
  function gitPicker(select, agentId) {
    const catalog = (operation, input = {}) => agentId
      ? peerRequest(agentId, 'projects', { action: 'catalog', operation, ...input })
      : request(operation === 'providers' ? '/api/workspace/git' : operation === 'organizations'
        ? `/api/workspace/git/${input.provider}/organizations`
        : `/api/workspace/git/${input.provider}/repositories?${new URLSearchParams({ page: input.page, ...(input.organization ? { organization: input.organization } : {}) })}`);
    dialog('Git repositories', d => {
      const content = node('div'); d.append(content);
      const showRepositories = async (provider, organization, page = 1) => {
        const result = await catalog('repositories', { provider, organization, page });
        for (const entry of result.entries) {
          const row = node('div'); row.append(node('span', `${entry.name}${entry.directory ? '' : ' · no local checkout'}`), button('Use as primary', () => select(entry, true)), button('Add repository', () => select(entry, false))); content.append(row);
        }
        if (result.hasMore) content.append(button('More repositories', () => showRepositories(provider, organization, page + 1)));
      };
      run(async () => {
        const { providers } = await catalog('providers');
        for (const provider of providers) content.append(button(provider.id, async () => {
          content.replaceChildren(button('My repositories', () => showRepositories(provider.id)));
          const organizations = await catalog('organizations', { provider: provider.id });
          for (const org of organizations.entries) content.append(button(org.name, () => showRepositories(provider.id, org.name)));
          if (organizations.hasMore) content.append(node('p', 'Additional organization pages are available through the backend catalog command/API.'));
        }));
      })();
    });
  }
  function streamDialog(project) {
    formDialog('New chat', (form, d) => {
      const name = field(form, 'Chat name', 'New chat');
      const directory = createSelect({ label: 'Execution directory', options: project.directories.map(p => ({ value: p, label: p })), value: project.directories[0] ?? '' }); form.append(directory.element);
      return async () => { const stream = await request('/api/workspace/streams', { projectId: project.id, title: name.value, cwd: directory.value }); d.close(); await refresh(); await selectStream(stream.id); };
    });
  }
  function settingsDialog(kind, object) {
    formDialog(`${kind} settings`, (form, d) => {
      const values = object?.settings ?? state.settings;
      const name = kind === 'global' ? undefined : field(form, 'Name', object.title);
      const model = field(form, 'Model reference (empty = inherit)', values.model ?? '');
      const thinking = field(form, 'Reasoning value supported by selected model (empty = inherit)', values.thinking ?? '');
      const instructions = field(form, 'Instructions', values.instructions ?? '');
      return async () => {
        const settings = Object.fromEntries(Object.entries({ model: model.value, thinking: thinking.value, instructions: instructions.value }).filter(([, value]) => value));
        if (kind === 'global') await request('/api/workspace/settings', settings);
        else await change(kind === 'project' ? 'projects' : 'streams', object.id, { title: name.value, settings });
        d.close(); await refresh();
      };
    });
  }
  function conversationDetails(conversation, agentName) {
    dialog('Conversation details', d => {
      const list = node('dl');
      for (const [label, value] of [['Agent', agentName], ['Chat', conversation.title], ['Execution directory', conversation.cwd]]) {
        list.append(node('dt', label), node('dd', value ?? 'Not available'));
      }
      d.append(list);
    });
  }
  function projectMenu(project, event) {
    const items = [
      ['Settings', () => settingsDialog('project', project)],
      ['New chat', () => streamDialog(project)],
      ['New subproject', () => projectDialog(project.id)],
      ['Archive', () => change('projects', project.id, { archived: true })],
      ['Delete (recoverable)', async () => { if (await confirmAction({ title: 'Delete project', message: 'Hide this project without deleting history?', confirmLabel: 'Delete', destructive: true })) await change('projects', project.id, { deleted: true }); }],
    ];
    if (capabilities['agent-hub'] === 1) items.splice(3, 0, ['Share settings with agents', async () => {
      const { results } = await request(`/api/workspace/projects/${project.id}/sync`, {});
      dialog('Sharing results', d => d.append(node('pre', results.length ? results.map(result => `${result.agent}: ${result.ok ? 'applied' : result.error}`).join('\n') : 'No connected agents.')));
    }]);
    items.push(['Hide project from sidebar', () => setAgentHidden(hideKey('project', undefined, project.id), true)]);
    popup(event, items);
  }
  // Quick access to the operator's own messages in the open chat (bounded: older pages load on demand).
  function showMyMessages() {
    const selection = remoteSelection, local = !selection && localHistory ? state.streams.find(stream => stream.id === localHistory.id) : undefined;
    const viewport = selection ? selection.viewport : localHistory?.viewport;
    if (!viewport) return;
    const messages = () => (selection ? chronological(selection.history ?? []) : local?.messages) ?? [];
    openMyMessages({
      getMessages: messages,
      hasEarlier: () => Boolean(selection?.before),
      loadEarlier: async () => { if (selection?.loadEarlier) await selection.loadEarlier(); },
      jump: id => { void jumpToMessage(id); },
      copy: async message => { await navigator.clipboard.writeText(message.text ?? ''); },
      // Fork from here: a new, independent chat that ends just before this message. The message text
      // is put in its composer so it can be changed before sending. The original chat stays as it is.
      fork: selection && (agentSnapshots.get(selection.agentId)?.features ?? []).includes('fork-from-message-v1') ? message => forkFromMessage(selection, message) : undefined,
    });
  }
  // Messenger-style actions beside a message (one delegated handler for relay AND local chats).
  const messageForAction = (id, name) => {
    if (id === 'live-answer') {
      // A quote/copy uses only visible text. Mutations require an actual history ID.
      if (name !== 'reply' && name !== 'copy') return;
      return liveMessage(remoteSelection ? remoteSelection.liveActivity : localHistory?.activity);
    }
    return (remoteSelection ? (remoteSelection.history ?? (name === 'react' ? remoteSelection.conversation?.messages : undefined) ?? []) : (localHistory?.messages ?? [])).find(message => message.id === id);
  };
  const actOnMessage = async (name, message) => {
    const selection = remoteSelection, agentId = selection?.agentId, chatId = selection ? selection.streamId : localHistory?.id;
    if (name === 'reply') { reply = replyTarget(message); if (!reply) throw Error('There is nothing to quote in this message.'); storeDraft(); renderReply(); input.focus(); return; }
    if (name === 'copy') { if (!await copyToClipboard(copyText(message))) throw Error('Copying is not possible here: select the text and use the keyboard.'); return true; }
    const key = `${agentId ?? 'local'}:${chatId}:${message.id}:${name}`;
    if (name === 'forward') {
      const idempotencyKey = forkAttempts.get(key) ?? crypto.randomUUID(); forkAttempts.set(key, idempotencyKey);
      const fork = agentId ? await peerRequest(agentId, 'streams', { action: 'fork', streamId: chatId, entryId: message.id, at: true, idempotencyKey })
        : await request(`/api/workspace/streams/${chatId}/fork`, { idempotencyKey, entryId: message.id, at: true });
      forkAttempts.delete(key);
      if (agentId) { drafts.set(JSON.stringify(['remote', agentId, fork.id]), { text: '', mode: 'steer' }); await showAgentStreams(agentId); await selectRemote(agentId, fork.id); }
      else { drafts.set(JSON.stringify(['local', fork.id, projectId ?? null]), { text: '', mode: 'steer' }); await refresh?.(); await selectStream?.(fork.id); }
      input.focus(); return;
    }
    if (name === 'delete') {
      if (!await confirmAction({ title: 'Delete from here', message: 'Delete this message and everything after it? The conversation continues from the message before it.', confirmLabel: 'Delete', destructive: true })) return;
      const idempotencyKey = crypto.randomUUID();
      if (agentId) { await peerRequest(agentId, 'streams', { action: 'rewind', streamId: chatId, entryId: message.id, idempotencyKey }); selection.history = undefined; selection.before = undefined; selection.conversation = undefined; selection.signature = undefined; selection.detached = false; await showRemote(selection); }
      else { await request(`/api/workspace/streams/${chatId}/rewind`, { idempotencyKey, entryId: message.id }); await refresh?.(); }
      input.focus();
    }
  };
  // React: the emoji hangs on the message (idempotent; the same emoji again, or a click on the chip, takes it back).
  const react = async (message, emoji, remove) => {
    const selection = remoteSelection, local = localHistory, agentId = selection?.agentId, chatId = selection ? selection.streamId : local?.id;
    const input = { streamId: chatId, messageId: message.id, emoji, ...(remove ? { remove: true } : {}) };
    const result = agentId ? await peerRequest(agentId, 'messages', { action: 'react', ...input }) : await request(`/api/workspace/streams/${chatId}/react`, input);
    // A late response must not repaint another chat or show its notice there.
    if (selection ? remoteSelection !== selection : localHistory !== local || remoteSelection) return;
    if (result?.refused) throw Error('This chat cannot take reactions.');
    // Patch only reactions on the current message; a refresh may already have supplied newer content.
    const swap = list => {
      const at = list?.findIndex(item => item.id === message.id) ?? -1;
      if (at < 0 || !Array.isArray(result?.reactions)) return false;
      list[at] = { ...list[at], reactions: result.reactions }; // The viewport caches rendered message objects by reference.
      return true;
    };
    if (selection) {
      // A reaction can itself emit history.reset. While the fresh page loads,
      // use the displayed page without restoring the cleared append-order window.
      const displayed = selection.conversation?.messages;
      const painted = selection.history ?? displayed;
      const changed = swap(painted);
      if (displayed !== painted) swap(displayed);
      if (swap(selection.stream?.view?.messages)) selection.stream.view.historyRevision++;   // a changed history is never a live-only frame
      selection.paintedHistory = undefined; selection.streamSlice = undefined;   // the next stream frame takes the full path
      if (changed) selection.viewport?.update(shownMessages(selection, chronological(painted)));
    } else if (local && swap(local.messages)) local.viewport.update(withLive(local.messages, local.activity));
    if (result?.deliveryUnknown) notice('Reaction saved, but agent delivery could not be confirmed. It will not be sent again automatically.');
  };
  const closePicker = () => { for (const open of body.querySelectorAll('.reaction-picker')) open.remove(); };
  const openPicker = (trigger, message) => {
    const row = trigger.closest('article'); const had = row?.querySelector('.reaction-picker'); closePicker(); if (!row || had) return;
    const picker = node('div', undefined, 'reaction-picker'); picker.setAttribute('role', 'menu'); picker.setAttribute('aria-label', 'React with an emoji');
    const mine = new Set(reactionsOf(message));
    for (const emoji of REACTION_EMOJIS) { const choice = node('button', emoji, 'reaction-choice'); choice.type = 'button'; choice.setAttribute('role', 'menuitemcheckbox'); choice.setAttribute('aria-checked', String(mine.has(emoji))); choice.setAttribute('aria-label', emoji); choice.dataset.reactionChoice = emoji; picker.append(choice); }
    row.append(picker);
    placePicker(picker);
  };
  // The picker lies inside the visible part of the chat column: pushed back from the right/left edge, below the bubble when the top is cut.
  function placePicker(picker) {
    const area = body.getBoundingClientRect();
    // Beside the bubble the picker stands directly above the action bar, whatever height the bar has (it wraps to one or two rows).
    const bar = picker.parentElement.querySelector(':scope>.message-actions');
    const rowBox = picker.parentElement.getBoundingClientRect(), barBox = bar?.getBoundingClientRect();
    if (barBox && (barBox.left >= rowBox.right - 1 || barBox.right <= rowBox.left + 1)) { picker.style.top = 'auto'; picker.style.bottom = `${Math.round(rowBox.bottom - barBox.top + 4)}px`; }
    let box = picker.getBoundingClientRect();
    if (box.top < area.top + 4) { picker.style.top = 'calc(100% + 4px)'; picker.style.bottom = 'auto'; box = picker.getBoundingClientRect(); }
    // The visible part of the column: below the pinned last-message strip, above the composer. Not enough room below the bubble: open above it;
    // not there either (a message taller than the view): at the lower edge of the visible part, over the bubble.
    const pinnedBottom = document.querySelector('.pinned-message:not([hidden])')?.getBoundingClientRect().bottom ?? area.top;
    const floor = Math.min(area.bottom, document.querySelector('.ui-composer-host')?.getBoundingClientRect().top ?? area.bottom) - 4, ceiling = Math.max(area.top, pinnedBottom) + 4;
    if (box.bottom > floor || box.top < ceiling) {
      const row = picker.parentElement.getBoundingClientRect(), height = box.height;
      if (row.top - height - 8 >= ceiling) { picker.style.top = 'auto'; picker.style.bottom = 'calc(100% + 4px)'; }
      else { picker.style.bottom = 'auto'; picker.style.top = `${Math.round(Math.max(ceiling, Math.min(floor - height, row.bottom - height - 40)) - row.top)}px`; }
      box = picker.getBoundingClientRect();
    }
    const shift = box.right > area.right - 8 ? area.right - 8 - box.right : box.left < area.left + 8 ? area.left + 8 - box.left : 0;
    if (shift) picker.style.translate = `${Math.round(shift)}px 0`;
  }
  body.addEventListener('click', event => { const quote = event.target?.closest?.('.message-quote'); if (quote && body.contains(quote)) { const open = quote.getAttribute('aria-expanded') !== 'true'; quote.setAttribute('aria-expanded', String(open)); } });
  // Tapping (or clicking) a message shows its action bar and keeps it there (touch screens have no hover); a tap anywhere else or Escape hides it.
  let selectedId;
  const messageKey = row => row?.dataset.historyId ?? row?.dataset.messageId;
  const applySelection = () => { for (const row of body.querySelectorAll('.ui-chat-message')) { const on = selectedId !== undefined && messageKey(row) === selectedId; if (on !== row.hasAttribute('data-selected')) row.toggleAttribute('data-selected', on); } };
  const select = id => { selectedId = id; applySelection(); };
  new MutationObserver(() => { if (selectedId !== undefined) applySelection(); }).observe(body, { childList: true, subtree: true });
  document.addEventListener('pointerdown', event => { if (selectedId !== undefined && !event.target?.closest?.('.ui-chat-message, .reaction-picker')) select(undefined); });
  body.addEventListener('click', event => {
    const row = event.target?.closest?.('.ui-chat-message'); if (!row || !body.contains(row)) return;
    if (event.target.closest('a, button, summary, input, textarea, select, details, .message-quote, .message-actions, .reaction-picker, .openui-block, [data-image-slot]')) return;
    if (String(window.getSelection?.() ?? '')) return; // selecting text is not a tap
    const id = messageKey(row); if (id === undefined) return;
    select(selectedId === id ? undefined : id);
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { closePicker(); select(undefined); } });
  document.addEventListener('pointerdown', event => { if (!event.target?.closest?.('.reaction-picker, [data-message-action=react]')) closePicker(); });
  body.addEventListener('click', event => {
    const chip = event.target?.closest?.('[data-reaction-choice], [data-message-reaction]');
    if (chip && body.contains(chip)) {
      const id = chip.closest('[data-history-id]')?.dataset.historyId ?? chip.closest('[data-message-id]')?.dataset.messageId;
      const message = id ? messageForAction(id, 'react') : undefined; if (!message) return;
      const emoji = chip.dataset.reactionChoice ?? chip.dataset.messageReaction, remove = chip.dataset.messageReaction !== undefined || reactionsOf(message).includes(emoji);
      event.preventDefault(); closePicker(); chip.disabled = true;
      void react(message, emoji, remove).catch(error => notice(error?.message || 'That did not work.')).finally(() => { chip.disabled = false; });
      return;
    }
    const trigger = event.target?.closest?.('[data-message-action]'); if (!trigger || !body.contains(trigger)) return;
    if (trigger.dataset.messageAction === 'react') { const id = trigger.closest('[data-history-id]')?.dataset.historyId ?? trigger.closest('[data-message-id]')?.dataset.messageId; const message = id ? messageForAction(id, 'react') : undefined; if (message) { event.preventDefault(); openPicker(trigger, message); } return; }
    const id = trigger.closest('[data-history-id]')?.dataset.historyId ?? trigger.closest('[data-message-id]')?.dataset.messageId;
    const message = id ? messageForAction(id, trigger.dataset.messageAction) : undefined; if (!message) return;
    event.preventDefault(); trigger.disabled = true;
    void actOnMessage(trigger.dataset.messageAction, message).then(done => {
      // Copy confirms at the icon itself (a check mark for a moment), never with a message in the way.
      if (done === true) { trigger.dataset.done = 'true'; setTimeout(() => { delete trigger.dataset.done; }, 1400); }
    }).catch(error => notice(error?.message || 'That did not work.')).finally(() => { trigger.disabled = false; });
  });
  const forkAttempts = new Map();
  async function forkFromMessage(selection, message) {
    const agentId = selection.agentId;
    // Only the PI gateway checks eligibility (a terminal session may be busy); Hayate agents fork from their own store.
    if ((agentSnapshots.get(agentId)?.features ?? []).includes('fork-eligibility-v1')) {
      const eligibility = await peerRequest(agentId, 'streams', { action: 'fork-eligibility', streamId: selection.streamId, entryId: message.id });
      if (!eligibility.eligible) throw Error(eligibility.reason || 'This session cannot be forked yet.');
    }
    const key = `${agentId}:${selection.streamId}:${message.id}`;
    const idempotencyKey = forkAttempts.get(key) ?? crypto.randomUUID();
    forkAttempts.set(key, idempotencyKey);
    const fork = await peerRequest(agentId, 'streams', { action: 'fork', streamId: selection.streamId, entryId: message.id, idempotencyKey });
    forkAttempts.delete(key);
    // Put the message text into the new chat's own draft before it opens.
    drafts.set(JSON.stringify(['remote', agentId, fork.id]), { text: typeof fork.text === 'string' ? fork.text : message.text ?? '', mode: 'steer' });
    await showAgentStreams(agentId); await selectRemote(agentId, fork.id);
  }
  async function forkChat(stream, agentId) {
    const features = agentSnapshots.get(agentId)?.features ?? agentRoster.find(agent => agent.id === agentId)?.features ?? [];
    if (agentId && features.includes('fork-eligibility-v1')) {
      const eligibility = await peerRequest(agentId, 'streams', { action: 'fork-eligibility', streamId: stream.id });
      if (!eligibility.eligible) {
        notice(eligibility.reason || 'This session cannot be forked yet.');
        return;
      }
    }
    const key = `${agentId ?? 'local'}:${stream.id}`;
    const idempotencyKey = forkAttempts.get(key) ?? crypto.randomUUID();
    forkAttempts.set(key, idempotencyKey);
    const fork = agentId
      ? await peerRequest(agentId, 'streams', { action: 'fork', streamId: stream.id, idempotencyKey })
      : await request(`/api/workspace/streams/${stream.id}/fork`, { idempotencyKey });
    forkAttempts.delete(key);
    if (agentId) { await showAgentStreams(agentId); await selectRemote(agentId, fork.id); }
    else { await refresh(); await selectStream(fork.id); }
  }
  function streamMenu(stream, event) {
    popup(event, [

      ['Settings', () => settingsDialog('stream', stream)],
      ['Details', () => conversationDetails(stream, state.agent)],
      ['Rename chat', () => formDialog('Rename chat', (form, d) => {
        const name = styleControl(document.createElement('input')); name.value = stream.title; name.required = true; name.maxLength = 160; name.setAttribute('aria-label', 'Chat name'); form.append(name);
        return async () => { await change('streams', stream.id, { title: name.value.trim() }); d.close(); };
      })],
      ['Fork chat', () => forkChat(stream)],
      ['Move to project…', () => popup(event, state.projects.filter(p => !p.deleted && !p.archived && p.importSource !== 'webui').map(p => [p.title, () => change('streams', stream.id, { projectId: p.id })]))],
      ['Remove from project', () => change('streams', stream.id, { projectId: null })],
      ['Convert to project', async () => { const p = await request(`/api/workspace/streams/${stream.id}/convert`, {}); await refresh(); await selectProject(p.id); }],
      ['Archive', async () => { await stopBeforeLeaving('local', stream.id); await change('streams', stream.id, { archived: true }); }],
      ['Delete (recoverable)', async () => { if (await confirmAction({ title: 'Delete chat', message: 'Stop whatever this chat is doing and hide it? History is kept.', confirmLabel: 'Delete', destructive: true })) { await stopBeforeLeaving('local', stream.id); await change('streams', stream.id, { deleted: true }); } }],
      ...pinItems(stream, undefined),
      ['Hide chat from sidebar', () => setAgentHidden(hideKey('chat', undefined, stream.id), true)],
    ]);
  }
  async function selectPiSessions(agentId) {
    const features = agentSnapshots.get(agentId)?.features ?? agentRoster.find(agent => agent.id === agentId)?.features;
    const neutral = features?.includes('session-bindings-v1');
    const sessionRequest = (operation, input) => peerRequest(agentId, ...sessionBindingRequest(features, operation, input));
    const result = await sessionRequest('list');
    dialog(neutral ? 'Select sessions' : 'Select PI sessions', d => {
      d.append(node('p', 'Add sessions as chats. Closing, archiving or removing a chat never stops the agent or deletes its native history.'));
      const search = node('input'); search.type = 'search'; search.placeholder = 'Search sessions'; search.setAttribute('aria-label', neutral ? 'Search sessions' : 'Search PI sessions');
      const sorter = createSelect({ label: 'Sort sessions', options: SORTS, value: 'recent' });
      const list = node('div'); d.append(search, sorter.element, list);
      const rows = [];
      const filter = () => { const query = search.value.toLocaleLowerCase(); for (const item of rows) item.row.hidden = !item.text().toLocaleLowerCase().includes(query); };
      search.oninput = filter;
      for (const session of sortSessions(result.sessions, 'recent')) {
        const { row, name, preview } = createSessionCard(session, {
          rename: neutral && !features?.includes('rename-streams') ? undefined : () => {
            formDialog('Rename session', (form, renameDialog) => {
              const editor = field(form, 'Session name', session.name ?? ''); editor.required = true; editor.maxLength = 300;
              form.append(node('p', `Updates the native ${neutral ? 'agent' : 'PI'} session name. Your messages and session stay unchanged.`, 'workspace-context'));
              const error = styleAlert(node('p', '', 'workspace-error')); error.setAttribute('role', 'alert'); form.append(error);
              return async () => {
                const next = editor.value.trim(); if (!next) { error.textContent = 'Enter a session name.'; return; }
                try {
                  await sessionRequest('rename', { sessionId: session.id, name: next });
                  session.name = next; name.textContent = next; row.setAttribute('aria-label', next); filter(); renameDialog.close(); await showAgentStreams(agentId);
                } catch { error.textContent = `Name could not be confirmed. Check the ${neutral ? 'native agent' : 'PI'} session before retrying.`; }
              };
            });
          },
          open: run(async () => { await sessionRequest('set', { sessionId: session.id, status: 'active' }); d.close(); await showAgentStreams(agentId); await selectRemote(agentId, session.id); }),
        });
        const item = { row, session, previewText: '', text: () => `${session.name} ${session.cwd} ${session.id} ${item.previewText}` }; rows.push(item);
        item.preview = preview; list.append(row);
      }
      // Changing the order moves the cards; their previews keep loading where they are.
      sorter.addEventListener('change', () => { const order = sortSessions(rows.map(item => item.session), sorter.value); for (const session of order) list.append(rows.find(item => item.session === session).row); });
      let index = 0;
      // Lazy bounded concurrency; names/search remain usable while previews load.
      for (let worker = 0; worker < Math.min(2, rows.length); worker++) void (async () => {
        await Promise.resolve(); // dialog builder runs before showModal().
        while (d.open && index < rows.length) {
          const item = rows[index++];
          try {
            const data = await sessionRequest('preview', { sessionId: item.session.id });
            item.previewText = data.messages.map(message => `${message.role}: ${message.text}`).join('\n');
            item.preview.textContent = item.previewText || 'No text messages yet'; filter();
          } catch { item.preview.textContent = 'Recent messages unavailable'; }
        }
      })();
      search.focus();
    });
  }
  async function restoreRemoteChats(agentId, source) {
    await showAgentStreams(agentId);
    source = agentSnapshots.get(agentId) ?? source;
    const gone = source.streams.filter(item => item.archived || item.deleted);
    const projects = source.features?.includes('project-manage-v1') ? source.projects.filter(item => item.archived || item.deleted) : [];
    dialog('Archived / removed chats', list => {
      if (!gone.length && !projects.length) list.append(node('p', 'Nothing archived or removed.', 'workspace-context'));
      for (const project of projects) list.append(button(`Restore project ${project.title}`, async () => {
        await peerRequest(agentId, 'projects', { action: 'update', projectId: project.id, patch: { archived: false, deleted: false } });
        list.close(); await showAgentStreams(agentId);
      }));
      for (const item of gone) list.append(button(`Restore ${item.title}${item.deleted ? ' (removed)' : ' (archived)'}`, async () => {
        await peerRequest(agentId, 'streams', { action: 'lifecycle', streamId: item.id, archived: false, deleted: false });
        list.close(); await showAgentStreams(agentId); await selectRemote(agentId, item.id);
      }));
    });
  }
  // New project on another agent (neutral feature `project-create-v1`): a name and a folder inside the roots that agent offers.
  function remoteProjectDialog(agentId, then, parentId) {
    const agent = agentRoster.find(item => item.id === agentId);
    formDialog('New project', (form, d) => {
      const name = field(form, 'Project name'); name.required = true;
      const cwd = field(form, 'Folder on the agent'); cwd.required = true;
      const additional = field(form, 'Additional directories (one per line)');
      const repositories = new Set();
      if (agent?.features?.includes('git-catalog-v1')) form.append(button('Choose Git repositories…', () => gitPicker((entry, primary) => {
        if (!entry.directory) { notice('This repository has no operator-configured checkout on this agent.'); return; }
        repositories.add(entry.directory);
        additional.value = [...new Set([...additional.value.split('\n').filter(Boolean), entry.directory])].join('\n');
        if (primary) cwd.value = entry.directory;
      }, agentId)));
      if (agent && canChooseDirectory(agent.features)) form.append(button('Choose directory…', async () => {
        const chosen = await pickDirectory(path => peerRequest(agentId, ...directoryRequest(agent.features, path)), { ...pickerOptions(agent), title: 'Choose project folder', start: cwd.value || undefined, useDefault: false });
        if (chosen) cwd.value = chosen;
      }));
      const idempotencyKey = crypto.randomUUID();
      return async () => {
        const answer = await peerRequest(agentId, 'projects', { action: 'create', title: name.value.trim(), cwd: cwd.value.trim(), idempotencyKey, ...(parentId !== undefined ? { parentId } : {}), ...(additional.value.trim() ? { directories: additional.value.split('\n').filter(Boolean) } : {}), ...(repositories.size ? { repositories: [...repositories] } : {}) });
        if (answer?.error) throw Error('The agent does not allow a project in this folder.');
        d.close();
        if (then) await then(answer); else await showAgentStreams(agentId);
      };
    });
  }
  const { settings: protocolSettings, projectMenu: protocolProjectMenu } = createAgentManagement({
    formDialog, field, peerRequest, snapshot: id => agentSnapshots.get(id), refresh: showAgentStreams, confirmAction, popup,
    hideProject: (agentId, id) => setAgentHidden(hideKey('project', agentId, id), true),
    newChat: async (agentId, id) => { await newAgentChat(agentId); await selectProject(id); },
    createProject: (agentId, parentId) => remoteProjectDialog(agentId, undefined, parentId),
    showSync: results => dialog('Sharing results', d => d.append(node('pre', results.length ? results.map(result => `${result.agent}: ${result.ok ? 'applied' : result.error}`).join('\n') : 'No connected agents.'))),
  });
  function remoteStreamMenu(stream, event, agentId = browsingAgent, source = peerState) {
    const move = async projectId => {
      await peerRequest(agentId, 'streams', { action: 'move', streamId: stream.id, projectId });
      await showAgentStreams(agentId);
    };
    const agent = agentRoster.find(agent => agent.id === agentId);
    const items = [
      ['Open chat', () => selectRemote(agentId, stream.id)],
      ['Details', async () => conversationDetails(await peerRequest(agentId, 'messages', { action: 'read', streamId: stream.id }), agent?.name ?? 'Remote agent')],
      ['Export conversation…', async () => {
        const conversation = await peerRequest(agentId, 'messages', { action: 'read', streamId: stream.id });
        const text = `# ${conversation.title}\n\n` + conversation.messages.map(message => `## ${message.role}\n\n${message.text}`).join('\n\n');
        const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
        const download = node('a'); download.href = url; download.download = `conversation-${stream.id}.md`; download.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }],
      ['Refresh chats', () => showAgentStreams(agentId)],
    ];
    if (agent?.features?.includes('stream-settings-v1')) items.push(['Settings', () => protocolSettings('stream', stream, agentId)]);
    if (agent?.features?.includes('stream-convert-v1')) items.push(['Convert to project', async () => { const project = await peerRequest(agentId, 'streams', { action: 'convert', streamId: stream.id }); await showAgentStreams(agentId); browsingAgent = agentId; peerState = agentSnapshots.get(agentId); await selectProject(project.id); }]);
    if (source.features?.includes('chat-fork-v1') || agent?.features?.some(feature => ['chat-fork-v1', 'fork-streams'].includes(feature))) items.push(['Fork chat', () => forkChat(stream, agentId)]);
    if (canBindSessions(agent?.features)) for (const [label, status] of [['Close chat', 'closed'], ['Archive chat', 'archived'], [agent?.features?.includes('session-bindings-v1') ? 'Remove chat (keep native history)' : 'Remove chat (keep PI history)', 'deleted']]) items.push([label, async () => {
      if (status === 'closed' && !await confirmAction({ title: 'Close chat', message: 'Remove this chat from the dashboard list? The native session and history stay unchanged; add it again through the session picker.', confirmLabel: 'Close chat' })) return;
      await peerRequest(agentId, ...sessionBindingRequest(agent.features, 'set', { sessionId: stream.id, status }));

      if (remoteSelection?.agentId === agentId && remoteSelection.streamId === stream.id) { clearRemote(); streamId = undefined; }
      await showAgentStreams(agentId);
    }]);
    // PI hosts rename through their native session name (pi-chats), not the generic streams action.
    if (agent?.features?.includes('pi-chat-bindings') && !agent.features.includes('rename-streams')) items.push(['Rename chat', () => formDialog('Rename chat', (form, d) => {
      const name = styleControl(document.createElement('input')); name.value = stream.title; name.required = true; name.maxLength = 160; name.setAttribute('aria-label', 'Chat name'); form.append(name);
      form.append(node('p', 'Updates the name in PI. Messages and session stay unchanged.', 'workspace-context'));
      return async () => { await peerRequest(agentId, 'messages', { action: 'pi-chats', operation: 'rename', sessionId: stream.id, name: name.value.trim() }); d.close(); await showAgentStreams(agentId); if (remoteSelection?.streamId === stream.id) headingText.textContent = name.value.trim(); };
    })]);
    if (agent?.features?.includes('rename-streams') && stream.canRename !== false) items.push(['Rename chat', () => formDialog('Rename chat', (form, d) => {
      const name = styleControl(document.createElement('input')); name.value = stream.title; name.required = true; name.maxLength = 160; name.setAttribute('aria-label', 'Chat name'); form.append(name);
      return async () => { await peerRequest(agentId, 'streams', { action: 'rename', streamId: stream.id, title: name.value.trim() }); d.close(); await showAgentStreams(agentId); };
    })]);
    if (agent?.features?.includes('organize-streams')) {
      for (const project of source.projects.filter(p => !p.deleted && !p.archived && p.id !== stream.projectId)) items.push([`Move to ${project.title}`, () => move(project.id)]);
      if (stream.projectId && agent.features.includes('standalone-chats')) items.push(['Remove from project', () => move(null)]);
      if (agent.features.includes('project-create-v1')) items.push(['Move to new project…', () => remoteProjectDialog(agentId, created => move(created.id))]);
    }
    // Hayate agents: archive / remove stop the chat's running turn first, then set the flag on the agent (history stays); restore lives in the agent menu.
    if (agent?.features?.includes('stream-lifecycle-v1')) for (const [label, flags, question] of [
      ['Archive chat', { archived: true }, undefined],
      ['Remove chat (recoverable)', { deleted: true }, 'Stop whatever this chat is doing and remove it from the list? History is kept on the agent.']]) items.push([label, async () => {
      if (question && !await confirmAction({ title: label, message: question, confirmLabel: 'Remove', destructive: true })) return;
      await stopBeforeLeaving(agentId, stream.id);
      await peerRequest(agentId, 'streams', { action: 'lifecycle', streamId: stream.id, ...flags });
      if (remoteSelection?.agentId === agentId && remoteSelection.streamId === stream.id) { clearRemote(); streamId = undefined; }
      await showAgentStreams(agentId);
    }]);
    items.push(...pinItems(stream, agentId));
    items.push(['Hide chat from sidebar', () => setAgentHidden(hideKey('chat', agentId, stream.id), true)]);
    popup(event, items);
  }
  function globalMenu(event) {
    if (unifiedLocal || browsingAgent || remoteSelection) {
      const agentId = remoteSelection?.agentId ?? browsingAgent ?? 'local';
      const source = agentSnapshots.get(agentId);
      popup(event, [['Appearance', () => openAppearance(message => notice(message))],
        ...(updates ? [['Updates & Changelog', updates.open]] : []),
        ['Ruhend / Dormant', () => dormantDialog(undefined, '', { centralOnly: true })],
        ['Spracheingabe / Speech input', () => openSpeechSettings(message => notice(message))],
        ['Fällige Aufgaben / Due tasks', () => openDue()],
        ...(source?.features?.includes('workspace-settings-v1') ? [['Global settings', () => protocolSettings('global', undefined, agentId)]] : []),
        ...(source?.features?.includes('stream-lifecycle-v1') ? [['Archived / deleted items', () => restoreRemoteChats(agentId, source)]] : []),
        ...(capabilities.credentials === 1 ? [['Credentials', credentialsDialog]] : []),
        ...(capabilities['agent-hub'] === 1 ? [['Agents', agentsDialog]] : [])]);
      return;
    }
    const items = [['Appearance', () => openAppearance(message => notice(message))], ['Ruhend / Dormant', () => dormantDialog(undefined, '', { centralOnly: true })], ['Spracheingabe / Speech input', () => openSpeechSettings(message => notice(message))], ['Global settings', () => settingsDialog('global')], ['Archived / deleted items', () => dialog('Restore items', list => {
      for (const [kind, values] of [['projects', state.projects], ['streams', state.streams]]) for (const value of values.filter(v => v.archived || v.deleted)) list.append(button(`Restore ${value.title}`, async () => { await change(kind, value.id, { archived: false, deleted: false }); list.close(); }));
    })]];
    if (updates) items.push(['Updates & Changelog', updates.open]);
    items.push(['Fällige Aufgaben / Due tasks', () => openDue()]);
    if (capabilities.credentials === 1) items.push(['Credentials', credentialsDialog]);
    if (capabilities['agent-hub'] === 1) items.push(['Agents', agentsDialog]);
    popup(event, items);
  }
  function credentialsDialog() {
    formDialog('Store a credential', (form, d) => {
      form.append(node('p', 'Write-only: values are never returned to the browser or sent to a chat.'));
      const label = field(form, 'Label'); const value = field(form, 'Secret', '', 'password'); value.autocomplete = 'new-password';
      const list = node('div'); form.append(list);
      run(async () => { const data = await request('/api/workspace/credentials'); for (const entry of data.entries) { const row = node('div'); row.append(node('span', `${entry.label} · ${entry.provider}`), button('Remove', async () => { await request(`/api/workspace/credentials/${entry.id}`, {}, 'DELETE'); row.remove(); })); list.append(row); } })();
      return async () => { await request('/api/workspace/credentials', { label: label.value, value: value.value }); value.value = ''; d.close(); };
    });
  }
  const connectionChecks = new Map();
  async function agentsDialog() {
    clearLocalHistory();
    notice(''); management = true; const revision = ++navigationRevision;
    headingText.textContent = 'Agents'; renderTargets(); body.replaceChildren(node('p', 'Loading registered agents…'));
    const isCurrent = () => management && revision === navigationRevision;
    try {
      const { renderAgentAdministration } = await import('/agent-administration.js');
      if (!isCurrent()) return;
      await renderAgentAdministration({ revision, isCurrent, notice, body, node, button, request, capabilities, outboundInvitation, registrationForm, outboundEnrollment, confirmAction, refreshAgents, agentsDialog, connectionChecks, peerRequest, formDialog, field, dialog,
        openChats(id) { agentPicker.value = id; return agentPicker.onchange(); },
        forgetAgent(id) {
          agentSnapshots.delete(id); connectionChecks.delete(id);
          if (browsingAgent === id) { browsingAgent = undefined; peerState = undefined; clearRemote(); }
        },
      });
    } catch { if (isCurrent()) body.replaceChildren(node('p', 'Could not load agent administration.'), button('Retry', agentsDialog)); }
  }
  function outboundInvitation(revision, supportedTypes) {
    const labels = { hayate: 'Hayate', pi: 'Pi', hermes: 'Hermes' };
    const types = Array.isArray(supportedTypes) ? supportedTypes.filter(type => Object.hasOwn(labels, type)) : ['hayate'];
    if (!types.length) { notice('Update the central AgentLink backend to create agent invitations.'); return; }
    formDialog('Invite outbound agent', (form, d) => {
      form.append(node('p', 'Choose the target agent type. Copy its setup prompt into that agent: it installs and configures its own connection. No manual connector configuration or inbound port is required. You approve the incoming connection separately.'));
      const agentType = createSelect({ label: 'Agent type', options: types.map(value => ({ value, label: labels[value] })), value: types[0] });
      form.append(agentType.element);
      if (!supportedTypes) form.append(node('p', 'This backend supports Hayate invitations only. Update the central backend to add Pi or Hermes.'));
      const name = field(form, 'Agent name'); name.required = true; name.maxLength = 160;
      const setupError = styleAlert(node('p', '', 'workspace-error')); setupError.setAttribute('role', 'alert'); setupError.hidden = true; form.append(setupError);
      return async () => {
        const selectedType = agentType.value;
        const invite = await request('/api/workspace/agent-relay', { name: name.value, ...(supportedTypes ? { agentType: selectedType } : {}) });
        if (selectedType !== 'hayate' && (invite.agentType !== selectedType || typeof invite.prompt !== 'string' || !invite.prompt)) {
          setupError.textContent = 'The backend did not return a matching agent setup prompt. Update the central backend before creating a new invitation.'; setupError.hidden = false;
          form.querySelector('button[type="submit"]').hidden = true; return;
        }
        d.close();
        if (!management || navigationRevision !== revision) return;
        headingText.textContent = 'Outbound invitation';
        const section = node('section', undefined, 'agent-management');
        const code = node('input'); code.type = 'password'; code.readOnly = true; code.value = invite.code; code.autocomplete = 'off'; code.setAttribute('aria-label', 'Outbound invitation code');
        const until = `Single use · expires ${new Date(invite.expiresAt).toLocaleTimeString()}`;
        // One paste does it all: the prompt already holds the dashboard URL, the code and the setup steps.
        if (typeof invite.prompt === 'string' && invite.prompt) {
          const prompt = node('textarea', undefined, 'enroll-prompt'); prompt.readOnly = true; prompt.value = invite.prompt; prompt.rows = 8; prompt.spellcheck = false;
          prompt.setAttribute('aria-label', 'Prompt for the target agent');
          const copied = node('span', '', 'enroll-copied'); copied.setAttribute('role', 'status');
          section.append(node('h2', 'Paste this into the target agent'), node('p', `Setup for ${labels[selectedType]}. The agent configures its own connector; the dashboard address and single-use code are already included. ${until}`), prompt,
            button('Copy prompt', async () => { await navigator.clipboard.writeText(invite.prompt); copied.textContent = 'Copied'; }), copied,
            node('h2', 'Code only'), node('p', invite.endpoint), code);
        } else section.append(node('h2', 'Connect the target agent'), node('p', invite.endpoint), node('p', until), code);
        section.append(
          button('Show code', event => { code.type = code.type === 'password' ? 'text' : 'password'; event.target.textContent = code.type === 'text' ? 'Hide code' : 'Show code'; }),
          button('Copy code', () => navigator.clipboard.writeText(code.value)),
          button('Back to incoming connections', agentsDialog));
        body.replaceChildren(section);
      };
    });
  }
  function outboundEnrollment(revision) {
    formDialog('Connect this agent outbound', (form, d) => {
      const endpoint = field(form, 'Central HTTPS endpoint', '', 'url'); endpoint.required = true;
      const code = field(form, 'Outbound invitation code', '', 'password'); code.required = true; code.autocomplete = 'one-time-code';
      form.append(node('p', 'Get a single-use invitation from the central dashboard. TLS and local relay policy must allow the endpoint. The central operator approves the connection after enrollment.'));
      return async () => {
        const input = { endpoint: endpoint.value, code: code.value.trim() }; code.value = '';
        await request('/api/workspace/agent-outbound', input); d.close();
        if (management && navigationRevision === revision) await agentsDialog();
      };
    });
  }
  function registrationForm(data) {
    management = true; const revision = ++navigationRevision; headingText.textContent = 'Register an agent'; renderTargets();
    const section = node('section', undefined, 'agent-management');
    section.append(node('h2', 'Connect a Hayate agent'), node('p', 'On the target agent, run /agent-hub pair. It returns the HTTPS endpoint and a single-use code valid for five minutes. The target must have its AgentLink endpoint enabled.'), node('p', 'Use the target’s registration code, never its browser password or an API token.'));
    const form = node('form', undefined, 'agent-registration');
    const name = field(form, 'Agent name'); name.required = true; name.maxLength = 160;
    const endpoint = field(form, 'HTTPS endpoint', '', 'url'); endpoint.required = true; endpoint.placeholder = 'https://agent.example.org';
    const code = field(form, 'Registration code', '', 'password'); code.required = true; code.autocomplete = 'one-time-code'; code.spellcheck = false;
    const selectedColor = field(form, 'Optional color (#rrggbb)'); selectedColor.pattern = '#[a-fA-F0-9]{6}';
    const adapter = createSelect({ label: 'Transport adapter', options: data.adapters.map(value => ({ value, label: value })), value: data.adapters[0] ?? '' });
    if (data.adapters.length > 1) form.append(adapter.element);
    const error = styleAlert(node('p', '', 'workspace-error')); error.setAttribute('role', 'alert'); error.hidden = true;
    const submit = node('button', 'Connect agent'); submit.type = 'submit';
    form.append(error, submit, button('Back to agents', agentsDialog)); section.append(form); body.replaceChildren(section);
    form.onsubmit = event => { event.preventDefault(); if (submit.disabled) return;
      run(async () => {
        error.hidden = true;
        const url = new URL(endpoint.value);
        if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) { error.textContent = 'Use a canonical HTTPS endpoint without credentials, path, query or fragment.'; error.hidden = false; return; }
        if (data.agents.some(agent => agent.adapter === adapter.value && new URL(agent.endpoint).href === url.href)) { error.textContent = 'This endpoint is already registered. Manage the existing registration instead.'; error.hidden = false; return; }
        const payload = { name: name.value, endpoint: url.origin, code: code.value.trim(), adapter: adapter.value, ...(selectedColor.value ? { color: selectedColor.value } : {}) };
        code.value = ''; submit.disabled = true;
        try {
          const registered = await request('/api/workspace/agents', payload);
          await refreshAgents();
          if (registered?.id) void request(`/api/work-items/v1/agents/${registered.id}/connect`, {}).catch(() => {});
          if (management && navigationRevision === revision) await agentsDialog();
        }
        catch { error.textContent = 'Registration was not confirmed. Check the agent list before trying again; obtain a fresh code on the target if needed. HTTPS certificate validation and target access policy must succeed.'; error.hidden = false; }
        finally { submit.disabled = false; }
      })();
    };
    name.focus();
  }
  function remoteStreams(agent) {
    dialog(agent.name, d => {
      const content = node('div'); d.append(content);
      const remote = (capability, input) => request(`/api/workspace/agents/${agent.id}/request`, { capability, input });
      run(async () => {
        const { streams } = await remote('streams', { action: 'list' });
        for (const stream of streams) content.append(button(`${stream.unread ? '● ' : ''}${stream.title}`, async () => {
          const conversation = await remote('messages', { action: 'read', streamId: stream.id });
          content.replaceChildren(node('p', `${agent.name} · ${stream.title}`));
          for (const message of conversation.messages) { const entry = node('article', undefined, `message ${message.role}`); entry.append(message.role === 'assistant' ? markdown(message.text) : node('p', message.text)); content.append(entry); }
          const form = node('form'), text = node('textarea'), submit = node('button', 'Send to agent'); submit.type = 'submit'; text.setAttribute('aria-label', 'Message to remote agent'); form.append(text, submit); content.append(form);
          const key = `workspace.remote.${agent.id}.${stream.id}`;
          let attempt;
          try { attempt = JSON.parse(sessionStorage.getItem(key)); if (attempt) text.value = attempt.text; } catch { /* Browser drafts are not authority. */ }
          form.onsubmit = event => { event.preventDefault(); run(async () => {
            if (!text.value.trim()) return;
            if (attempt && attempt.text !== text.value.trim()) attempt = undefined; // a changed message replaces the unconfirmed one, it never blocks
            attempt ??= { action: 'send', streamId: stream.id, id: crypto.randomUUID(), text: text.value.trim() };
            sessionStorage.setItem(key, JSON.stringify(attempt)); submit.disabled = true;
            try { await remote('messages', attempt); text.value = ''; attempt = undefined; sessionStorage.removeItem(key); content.append(node('p', 'Accepted by target. Reopen the stream to refresh its reply.')); }
            finally { submit.disabled = false; }
          })(); };
        }));
        if (!streams.length) content.append(node('p', 'No shared streams. Create one on the target agent.'));
      })();
    });
  }
  function measureSend(phase, start, id, status) {
    try {
      const name = 'webui:submit-to-' + phase;
      if (performance.getEntriesByName(name).length >= 128) performance.clearMeasures(name);
      performance.measure(name, { start, detail: { id, status } });
    } catch { /* Optional local timing must never affect delivery. */ }
  }
  composer.onsubmit = event => {
    event.preventDefault();
    if (sending() || creatingModelChat || remoteSelection?.modelPending || remoteSelection?.conversation?.readOnly || (remoteSelection?.stale && !canQueueOffline(remoteSelection))) return;
    let submittedDraft = activeDraftKey, ownsSendLock = true;
    const version = versionOf(submittedDraft);
    const submittedRevision = ++version.submit, submittedDraftRevision = version.edit;
    const unchanged = () => version.submit === submittedRevision && version.edit === submittedDraftRevision;
    const initialNavigation = navigationRevision, submittedReply = reply, initialFolder = folderChoice;
    const stillHere = () => navigationRevision === initialNavigation && activeDraftKey === submittedDraft && !document.body.classList.contains('auth-locked');
    const started = performance.now();
    const previousError = errorBox.textContent;
    sendingDrafts.add(submittedDraft); send.disabled = true; renderAttachments();
    run(async () => {
    try {
    if (!input.value.trim() && !mediaDrafts.list(activeDraftKey).length) return;
    const submittedAgent = remoteSelection?.agentId ?? browsingAgent;
    const requestId = crypto.randomUUID();
    measureSend('locked', started, requestId, 'checking');
    if (!stillHere()) return;
    if (!remoteSelection && submittedAgent && !featuresOf(submittedAgent)?.includes('idempotent-stream-create')) {
      const choiceKey = newChatModelChoiceKey(submittedAgent, newChatDestination());
      const initialModel = newChatModelChoices.get(choiceKey);
      const available = await ensureChatFeatures(submittedAgent, stillHere);
      measureSend('features', started, requestId, available ? 'ready' : 'cancelled');
      if (!stillHere() || !available) return;
      if (!unchanged() || reply !== submittedReply || initialFolder !== folderChoice || initialModel !== newChatModelChoices.get(choiceKey)) {
        throw Error('Draft changed while checking the connection. Nothing was sent.');
      }
    }
    const submittedFeatures = [...(featuresOf(submittedAgent) ?? [])];
    const queueTarget = remoteSelection, queueAgent = durableChatAgent(queueTarget);
    const requestedMode = piMode.value;
    const queuedDrafts = mediaDrafts.list(submittedDraft), offlineQueue = canQueueOffline(queueTarget);
    if (offlineQueue && requestedMode === 'idle') throw Error('Send when idle requires a connected agent. Nothing was sent.');
    const typedForQueue = input.value.trim();
    const queueText = withReply(typedForQueue, submittedReply);
    const queueKey = queueTarget && JSON.stringify(['backend-chat', queueTarget.agentId, queueTarget.streamId]);
    const priorQueue = queueKey && attempts.get(queueKey);
    const sameQueue = priorQueue?.text === queueText && !queuedDrafts.length;
    // The outbox admits follow-ups; it does not implement the agent's atomic idle mode.
    // An uncertain outbox attempt must never migrate to the live path.
    // Never switch an unresolved first prompt or live fallback to the outbox.
    const priorLive = queueTarget && attempts.get(`remote:${projectId}:${queueTarget.agentId}:${queueTarget.streamId}`);
    const sameLive = priorLive?.dispatched && priorLive.text === queueText && !queuedDrafts.length;
    const queueEligible = !sameLive && capabilities['chat-outbox-v1'] === 1 && queueTarget && requestedMode !== 'idle' && (offlineQueue || requestedMode === 'followUp') && !queuedDrafts.length && !/^\s*\//.test(typedForQueue);
    let liveFallbackAttempt;
    if (sameQueue && requestedMode === 'idle') throw Error('A previous submission is still unconfirmed. Nothing was resent.');
    if ((sameQueue && !sameLive) || queueEligible) {
      if (sameQueue && priorQueue.liveFallbackStarted) throw Error('Live delivery is unconfirmed. This message was not resent.');
      if (capabilities['chat-outbox-v1'] !== 1) throw Error('Durable chat capability is unavailable. This message was not sent.');
      const attempt = sameQueue ? priorQueue : { id: crypto.randomUUID(), agentId: queueTarget.agentId, streamId: queueTarget.streamId, text: queueText, mode: 'followUp' };
      attempts.set(queueKey, attempt);
      sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
      try {
        await outbox.submit(attempt, {
          sentAt: Date.now() + serverOffsetMs, floor: newestTime(queueTarget.history),
          liveAtSend: visibleLiveText(queueTarget.liveText)?.length ?? 0,
        });
      } catch (error) {
        if (!isExplicitUnsupported(error) || queueTarget?.stale || queueAgent?.connected === false) throw error;
        if (!stillHere() || !unchanged() || reply !== submittedReply) throw Error('Draft changed. Nothing was sent.');
        liveFallbackAttempt = attempt;
        attempt.liveFallbackStarted = true;
        sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
      }
      if (!liveFallbackAttempt) {
        attempts.delete(queueKey);
        sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
        if (unchanged()) clearSentDraft(submittedDraft, typedForQueue);
        return;
      }
    }
    if (offlineQueue) throw Error('Commands and attachments cannot be queued offline. Nothing was sent.');
    const submittedIntent = captureDeliveryIntent(submittedFeatures, requestedMode, remoteSelection?.conversation);
    if (submittedAgent) rejectUnsupportedIdle(submittedFeatures, submittedIntent.mode);
    const submittedMode = !remoteSelection && !browsingAgent && capabilities['local-delivery-mode-v1'] !== 1 ? undefined : submittedIntent.mode, submittedControlRef = submittedIntent.controlRef;
    let submittedImages = [...mediaDrafts.list(submittedDraft)];
    let imageDraftIdentity = submittedImages.map(item => item.id).join(':');
    if (capabilities['local-agent'] === false && !browsingAgent && !remoteSelection) throw Error('Choose a registered agent before sending');
    let id = streamId || '';
    if (browsingAgent && !remoteSelection) id = `remote-new:${browsingAgent}`;
    if (remoteSelection || id.startsWith('remote-new:')) {
      const typed = typedForQueue, text = queueText;
      let submittedProject = projectId, submittedNavigation = navigationRevision;
      let agentId = remoteSelection?.agentId ?? id.split(':')[1];
      let remoteId = remoteSelection?.streamId ?? (id.startsWith('remote:') ? id.split(':')[2] : null);
      const baseKey = `remote:${projectId}:${agentId}:${remoteId ?? 'new'}`;
      const detachedIdle = submittedMode === 'idle' && canControlTurn(submittedFeatures);
      const trackedIdle = detachedIdle && submittedFeatures.includes('idle-submission-v1') && !/^\s*\/(?:reload|compact)(?:\s|$)/.test(text);
      let key = baseKey;
      if (detachedIdle && remoteId) {
        const existing = [...attempts].find(([k, a]) => k.startsWith(`${baseKey}:idle:`) && a.text === text && a.mode === submittedMode && (a.imageDraftIdentity ?? '') === imageDraftIdentity);
        if (existing && idleInFlight.has(existing[1].id)) { notice('This idle message is still awaiting a response; it was not resent.'); return; }
        key = existing?.[0] ?? `${baseKey}:idle:${crypto.randomUUID()}`;
      }
      let attempt = attempts.get(key);
      if (attempt && remoteId) {
        let status;
        try { status = await checkSubmission(agentId, remoteId, attempt); } catch { /* No proof of acceptance or refusal. */ }
        if (!stillHere()) return;
        const sameSubmission = attempt.text === text && (attempt.imageDraftIdentity ?? '') === imageDraftIdentity;
        if (sameSubmission && status?.status === 'pending') throw Error('Delivery is still unconfirmed. The message was not resent.');
        if (sameSubmission && attempt.dispatched && !attempt.refused && !['accepted', 'queued', 'rejected'].includes(status?.status)) {
          throw Error('Delivery is still unconfirmed. The message was not resent.');
        }
        if (status?.status === 'queued') {
          if (attempt.text === text && attempt.mode === submittedMode && (attempt.imageDraftIdentity ?? '') === imageDraftIdentity && unchanged()) clearSentDraft(submittedDraft, typed);
          return;
        }
        if ((attempt.queued || attempt.idleSubmitted) && status?.status !== 'accepted' && status?.status !== 'rejected') throw Error('Delivery is still unconfirmed. The message was not resent.');
        if (status?.status === 'accepted') {
          attempts.delete(key);
          if (priorQueue?.id === attempt.id) attempts.delete(queueKey);
          sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
          const prior = acceptedMessages.get(JSON.stringify(['remote', agentId, remoteId]))?.find(item => item.id === attempt.id);
          if (prior) {
            applyDeliveryReceipt(prior, status);
            if (remoteSelection) { remoteSelection.signature = undefined; void showRemote(remoteSelection, true).catch(() => {}); }
          }
          const acceptedImages = new Set((attempt.imageDraftIdentity ?? '').split(':').filter(Boolean));
          for (const item of mediaDrafts.list(submittedDraft)) if (acceptedImages.has(item.id)) mediaDrafts.remove(submittedDraft, item.id);
          renderAttachments();
          if (attempt.text === text) { if (unchanged()) clearSentDraft(submittedDraft, typed); notice('The earlier message was accepted. It was not resent. New image drafts were kept.'); return; }
          submittedImages = submittedImages.filter(item => !acceptedImages.has(item.id));
          imageDraftIdentity = submittedImages.map(item => item.id).join(':');
          attempt = undefined;
        }
      }
      // A changed image selection (or text, below) replaces an unconfirmed earlier attempt with a new submission; it never blocks the composer.
      if (attempt && ((attempt.imageDraftIdentity ?? '') !== imageDraftIdentity || attempt.mode !== submittedMode)) attempt = undefined;
      attempt ??= { id: liveFallbackAttempt?.id ?? requestId, creationKey: crypto.randomUUID(), text, mode: submittedMode };
      if (attempt.text !== text) {
        // Explicit operator policy: a different draft discards the old attempt,
        // never replays it. The new draft gets its own submission identity.
        attempts.delete(key);
        attempt = { id: crypto.randomUUID(), creationKey: crypto.randomUUID(), text, mode: submittedMode };
        sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
      }
      attempts.set(key, attempt); sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); send.disabled = true;
      let consumeModelChoice;
      try {
        if (!remoteId) {
          const agent = agentRoster.find(agent => agent.id === agentId);
          if (agent?.authorizationRevoked || agent?.connected === false) throw Error('The agent is offline. Nothing was sent.');
          if (!agent?.features?.includes('idempotent-stream-create')) {
            // Features unknown = the agent never answered (connector offline or restarting), not an agent that cannot do it.
            if (!agent?.features?.length || agentSnapshots.get(agentId)?.unavailable) throw Error(`${agent?.name ?? 'The agent'} is not reachable right now (its connector may be offline). Nothing was sent; try again once it is connected.`);
            throw Error('This agent cannot create chats safely from the dashboard. Nothing was sent; update its connector.');
          }
          const destination = newChatDestination();
          if (!destination && !agent.features.includes('standalone-chats')) throw Error('Choose a shared project; this agent has not enabled standalone chats.');
          // Optional folder: only what the operator chose beforehand; otherwise the agent's own cwd (no cwd sent).
          const cwd = !destination && canChooseDirectory(agent.features) ? newChatCwd(agentId) : '';
          if (attempt.cwd !== undefined && attempt.cwd !== cwd) {
            // Like a changed draft: a different folder is a NEW submission, never a replay of the earlier
            // (possibly already created) chat in the old folder. The shown choice is what is sent.
            attempt = { id: crypto.randomUUID(), creationKey: crypto.randomUUID(), text, imageDraftIdentity: attempt.imageDraftIdentity, mode: submittedMode };
            attempts.set(key, attempt);
          }
          if (attempt.cwd === undefined) { attempt.cwd = cwd; sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); }
          const choiceKey = newChatModelChoiceKey(agentId, destination);
          const picked = newChatModelChoices.get(choiceKey)?.current;
          const choice = picked ? { ...picked } : null;
          if (picked) consumeModelChoice = () => {
            // Do not clear a newer selection made while this submission was in flight.
            if (newChatModelChoices.get(choiceKey)?.current === picked) newChatModelChoices.delete(choiceKey);
          };
          if (attempt.modelChoice !== undefined && JSON.stringify(attempt.modelChoice) !== JSON.stringify(choice)) {
            // A changed choice must not reuse a possibly-created stream with a different configuration.
            attempt = { id: crypto.randomUUID(), creationKey: crypto.randomUUID(), text, cwd, imageDraftIdentity: attempt.imageDraftIdentity, mode: submittedMode };
            attempts.set(key, attempt);
          }
          if (attempt.modelChoice === undefined) { attempt.modelChoice = choice; sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); }
          attempt.imageDraftIdentity = imageDraftIdentity;
          sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
          measureSend('create', started, attempt.id, 'creating');
          const stream = attempt.createdStream ?? await startupRequest(agentId, { action: 'create', projectId: destination, title: typed.slice(0, 72), idempotencyKey: attempt.creationKey, ...(attempt.cwd ? { cwd: attempt.cwd } : {}) }, stillHere);
          if (!stream?.id || typeof stream.id !== 'string') throw Error('Creation is unconfirmed. Nothing was sent.');
          measureSend('created', started, attempt.id, 'created');
          remoteId = stream.id;
          attempt.createdStream = { id: remoteId, title: stream.title ?? typed.slice(0, 72), projectId: stream.projectId ?? destination };
          sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
          if (!stillHere()) return;
          if (attempt.modelChoice && attempt.modelApplied !== true) {
            const wanted = choiceToSend(attempt.modelChoice);
            // The created chat's own state is authoritative. An apply with an unknown outcome (lost answer, reload
            // mid-request) is only READ back, never written again automatically. A read may echo the request,
            // so only the apply's own complete response can confirm it.
            const readBack = async () => {
              let current; try { current = (await controls.models(agentId, remoteId))?.current; } catch { /* unknown */ }
              return { outcome: readBackOutcome(wanted, current), current };
            };
            let outcome, current;
            if (attempt.modelApplying) ({ outcome, current } = await readBack());
            else {
              attempt.modelApplying = true; sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
              let result;
              try { result = await controls.chooseModel(agentId, remoteId, wanted); } catch { ({ outcome, current } = await readBack()); }
              if (!outcome) {
                if (result?.refused || result?.accepted === false) { outcome = 'refused'; current = result?.current; }
                else {
                  // Only a reported state confirms. An accepted-only answer (`{ accepted: true }`, e.g. Hayate agents that
                  // deliver `/model` + `/reasoning`) or an incomplete `current` proves nothing yet: read the chat once.
                  current = result?.current; outcome = modelOutcome(wanted, current);
                  if (outcome === 'unknown') ({ outcome, current } = await readBack());
                }
              }
            }
            if (!stillHere()) return;
            if (outcome !== 'confirmed') {
              // Differing, refused or unknown: the chat exists and stays as it is; nothing is sent. This submission, its
              // text, reply and images move to that chat, which opens so its real model is visible and changeable in
              // the header; sending there is an explicit operator action and never creates another chat.
              attempts.delete(key);
              const chatProject = attempt.createdStream.projectId;
              const { modelChoice, modelApplying, modelApplied, creationKey, cwd: _cwd, ...handed } = attempt;
              attempts.set(`remote:${chatProject}:${agentId}:${remoteId}`, { ...handed, modelOutcome: outcome });
              sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
              const chatDraft = JSON.stringify(['remote', agentId, remoteId]);
              if (activeDraftKey === submittedDraft) storeDraft();
              const kept = drafts.get(submittedDraft); if (kept) { drafts.set(chatDraft, kept); drafts.delete(submittedDraft); }
              mediaDrafts.move(submittedDraft, chatDraft);
              if (activeDraftKey === submittedDraft) activeDraftKey = undefined;
              consumeModelChoice?.();
              if (folderChoice?.agentId === agentId) { folderChoice = undefined; renderFolder(); }
              notice(handoverMessage(outcome, attempt.modelChoice, current));
              openCreatedChat(agentId, attempt.createdStream);
              return;
            }
            attempt.modelApplied = true; attempt.modelApplying = false; sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
          }
          if (!stillHere()) return;
          // Commit the handoff before sending. Even a refused or lost first
          // prompt belongs to this stream, never to another create operation.
          const created = attempt.createdStream;
          const chatDraft = JSON.stringify(['remote', agentId, remoteId]);
          storeDraft(); drafts.set(chatDraft, drafts.get(submittedDraft)); drafts.delete(submittedDraft);
          mediaDrafts.move(submittedDraft, chatDraft);
          attempts.delete(key);
          key = `remote:${created.projectId}:${agentId}:${remoteId}` + (detachedIdle ? ':idle:' + attempt.id : '');
          attempts.set(key, attempt);
          sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
          draftVersions.delete(submittedDraft); draftVersions.set(chatDraft, version);
          sendingDrafts.delete(submittedDraft); submittedDraft = chatDraft; sendingDrafts.add(chatDraft);
          activeDraftKey = undefined;
          consumeModelChoice?.(); folderChoice = undefined;
          openCreatedChat(agentId, created);
          submittedProject = projectId; submittedNavigation = navigationRevision;
        }
        const previousIds = remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId ? (remoteSelection.history ?? []).map(message => message.id) : [];
        const receiptKey = JSON.stringify(['remote', agentId, remoteId]);
        const receipts = acceptedMessages.get(receiptKey) ?? [...(storedReceipts.get(receiptKey) ?? [])];
        let receipt = receipts.find(item => item.id === attempt.id);
        if (receipt?.retrying) return;
        if (!receipt && text.trim() !== '/reload' && !/^\/compact(?:\s|$)/.test(text.trim())) {
          // The draft previews are released once the send is done; the receipt keeps its own copies so the sent images stay visible.
          const sameChat = remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId;
          receipt = { id: attempt.id, text, mode: submittedMode, ...(submittedFeatures.includes('message-receipts-v1') ? { exactIdentity: true } : {}), ...(submittedFeatures.includes('submission-status-display-v1') ? { retainStatus: true } : {}), submittedRevision, draftRevision: submittedDraftRevision, previousIds, liveAtSend: sameChat ? visibleLiveText(remoteSelection.liveText)?.length ?? 0 : 0, sentAt: Date.now() + serverOffsetMs, floor: newestTime(remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId ? remoteSelection.history : []), sending: true, unconfirmed: true, previews: submittedImages.map(item => ({ url: URL.createObjectURL(item.file), name: item.file.name })) };
          receipts.push(receipt);
        }
        acceptedMessages.set(receiptKey, receipts);
        // Render uncertainty before waiting for transport acknowledgement. A
        // failed response does not prove the native owner rejected this input.
        if (remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId) {
          remoteSelection.signature = undefined;
          void showRemote(remoteSelection, true).catch(() => {});
        }
        if (submittedImages.length && !attempt.attachments) {
          attempt.imageDraftIdentity = imageDraftIdentity;
          const uploaded = [];
          try {
            for (const item of submittedImages) uploaded.push(await uploadDraftImage(item, chunk => peerRequest(agentId, 'messages', { action: 'media-chunk', streamId: remoteId, chunk })));
          } catch (error) {
            // No prompt was dispatched. Drop this optimistic bubble and leave
            // the original attachments in the draft for the next send.
            if (receipt) {
              acceptedMessages.set(receiptKey, (acceptedMessages.get(receiptKey) ?? []).filter(row => row !== receipt));
              for (const preview of receipt.previews ?? []) URL.revokeObjectURL(preview.url);
              const selection = remoteSelection;
              if (selection?.agentId === agentId && selection.streamId === remoteId) void showRemote(selection, true).catch(() => {});
            }
            throw error;
          }
          attempt.attachments = uploaded;
        }
        const payload = { action: 'send', streamId: remoteId, id: attempt.id, text, ...(attempt.attachments?.length ? { attachments: attempt.attachments } : {}), ...(canControlTurn(submittedFeatures) && attempt.mode ? { mode: attempt.mode } : {}), ...(submittedFeatures.includes('run-control-v1') || submittedFeatures.includes('generation-control-v1') ? { controlRef: submittedControlRef } : {}) };
        if (receipt) { receipt.payload = payload; receipt.retryable = false; receipt.refused = false; receipt.sending = true; receipt.unconfirmed = true; }
        if (trackedIdle) {
          // Record the attempt before sending: the gateway could enqueue it and
          // then lose the acknowledgement or restart without a readable receipt.
          attempt.idleSubmitted = true;
          sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
        }
        let delivery;
        try {
          if (document.body.classList.contains('auth-locked') || navigationRevision !== submittedNavigation || remoteSelection?.stale || remoteSelection?.conversation?.readOnly) throw Object.assign(Error('Chat changed. Nothing was sent.'), { code: 'PRE_DELIVERY_REJECTED' });
          measureSend('dispatch', started, attempt.id, 'sending');
          const deliveryRequest = dispatchMessage(agentId, payload, attempt, receipt);
          if (detachedIdle) {
            idleInFlight.add(attempt.id);
            sendingDrafts.delete(submittedDraft); ownsSendLock = false; renderTargets();
          }
          delivery = deliveryReceipt(await deliveryRequest);
          measureSend('receipt', started, attempt.id, delivery.refused ? 'refused' : delivery.queued ? 'queued' : 'accepted');
        } catch (error) {
          measureSend('failure', started, attempt.id, definiteRefusal(error) ? 'refused' : 'unknown');
          if (receipt?.observedStatus) { reconcileDelivered(agentId, remoteId, receipt); return; }
          if (receipt) { receipt.sending = false; receipt.refused = definiteRefusal(error); receipt.retryable = true; }
          attempt.refused = definiteRefusal(error);
          if (detachedIdle && attempt.refused) delete attempt.idleSubmitted;
          if (remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId) { remoteSelection.signature = undefined; void showRemote(remoteSelection, true).catch(() => {}); }
          throw error;
        } finally { if (detachedIdle) idleInFlight.delete(attempt.id); }
        if (delivery?.refused) {
          if (receipt?.observedStatus) { reconcileDelivered(agentId, remoteId, receipt); return; }
          if (detachedIdle && !attempt.createdStream) attempts.delete(key);
          if (receipt) { receipt.sending = false; receipt.refused = true; receipt.retryable = true; }
          if (remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId) { remoteSelection.signature = undefined; void showRemote(remoteSelection, true).catch(() => {}); }
          attempt.refused = true;
          delete attempt.idleSubmitted;
          throw Error(SEND_REFUSALS[delivery.refused] ?? SEND_REFUSALS.rejected);
        }
        if (previousError && errorBox.textContent === previousError && Object.values(SEND_REFUSALS).includes(previousError)) notice('');
        if (delivery?.output && delivery.operation !== 'prompt') notice(delivery.output);
        if (delivery?.operation === 'compact') notice('Kompaktiert …');
        else if (delivery?.operation === 'reload' && delivery.completion !== 'completed') {
          // Admitted, not finished. The notice ends by itself as soon as the chat is listed again.
          const waiting = 'Reload läuft …';
          notice(waiting, { sticky: true });
          void watchReload({ list: () => peerRequest(agentId, 'streams', { action: 'list' }), streamId: remoteId, cancelled: () => errorBox.textContent !== waiting })
            .then(result => { if (errorBox.textContent !== waiting) return; notice(result === 'back' ? '' : 'Reload unbestätigt.'); if (result === 'back' && remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId) { remoteSelection.signature = undefined; void showRemote(remoteSelection, true).catch(() => {}); } });
        }
        else if (receipt) {
          if (delivery?.queued === true) {
            updateIdleReceipt(receipt, 'queued');
            // Keep the identity through refresh so the same input cannot be
            // enqueued again while the native owner is still working.
            retainIdleAttempt(submittedProject, agentId, remoteId, receipt);
          } else {
            applyDeliveryReceipt(receipt, delivery);
            if (receipt.retainStatus) cacheStatusReceipts(receiptKey, acceptedMessages.get(receiptKey) ?? []);
          }
        }
        if (detachedIdle && remoteSelection?.agentId === agentId && remoteSelection.streamId === remoteId) { remoteSelection.signature = undefined; void showRemote(remoteSelection, true).catch(() => {}); }
        if (delivery?.queued !== true) attempts.delete(key);
        if (liveFallbackAttempt || priorQueue?.id === attempt.id) attempts.delete(queueKey);
        consumeModelChoice?.();
        // The folder choice belongs to this submission until it is delivered: a retry after a failed or
        // unconfirmed first message stays the SAME attempt (same creation key, same chat, same folder).
        if (!detachedIdle && folderChoice?.agentId === agentId) { folderChoice = undefined; renderFolder(); }
        const draftUntouched = unchanged();
        if (draftUntouched) clearSentDraft(submittedDraft, typed);
        for (const item of submittedImages) mediaDrafts.remove(submittedDraft, item.id); renderAttachments();
        if (draftUntouched && projectId === submittedProject && navigationRevision === submittedNavigation && input.value.trim() === typed) { input.value = ''; if (reply === submittedReply) { reply = undefined; renderReply(); } }
        // Clear only the submitted draft before applying native command input.
        if (draftUntouched && delivery?.prefill && activeDraftKey === submittedDraft) { input.value ||= delivery.prefill; storeDraft(); }
        if (projectId === submittedProject && navigationRevision === submittedNavigation) {
          const selection = remoteSelection;
          if (selection?.agentId === agentId && selection.streamId === remoteId && selection.viewport) {
            // Transport acceptance unlocks the composer; list and history reads are not part of sending.
            if (selection.stream?.streaming && !selection.detached && transport?.mode === 'websocket') {
              scheduleStreamRender(selection);
              selection.viewport.scrollToEnd();
            } else {
              // Do not let a stalled read leave the optimistic bubble at “sending”.
              if (receipt && selection.conversation) void showRemote(selection, true).catch(() => {});
              void reopenAfterSend(agentId, remoteId).catch(() => refreshFailed(JSON.stringify([agentId, submittedProject, remoteId]), submittedNavigation));
            }
          } else if (selection?.agentId === agentId && selection.streamId === remoteId) {
            void showRemote(selection).catch(() => refreshFailed(JSON.stringify([agentId, submittedProject, remoteId]), submittedNavigation));
          }
        }
      } finally { sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); if (ownsSendLock) send.disabled = creatingModelChat || !!remoteSelection?.modelPending || remoteSelection?.stale === true || remoteSelection?.conversation?.readOnly === true; }
      return;
    }
    const typed = input.value.trim(), text = withReply(typed, submittedReply), submittedProject = projectId, submittedNavigation = navigationRevision;
    if (!id) {
      const key = `create:local:${projectId ?? 'standalone'}`;
      let creation = attempts.get(key);
      if (!creation || creation.text !== text) creation = { creationKey: crypto.randomUUID(), text }; // different input: a new creation, never blocked by the old one
      attempts.set(key, creation); sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
      const stream = await request('/api/workspace/streams', { projectId: projectId ?? null, title: typed.slice(0, 72), idempotencyKey: creation.creationKey });
      id = stream.id;
      // The new stream's first attempt carries the same image selection; otherwise
      // a first send with images would be rejected as a changed draft.
      if (!attempts.has(id)) attempts.set(id, { id: crypto.randomUUID(), text, imageDraftIdentity, mode: submittedMode });
      attempts.delete(key); sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts]));
      if (navigationRevision === submittedNavigation) { streamId = id; await refresh(); }
    }
    let attempt = attempts.get(id);
    // Same text and images: replay the unconfirmed attempt (same id, the agent deduplicates). Anything else is a new submission.
    if (!attempt || attempt.text !== text || (attempt.imageDraftIdentity ?? '') !== imageDraftIdentity || attempt.mode !== submittedMode) attempt = { id: crypto.randomUUID(), text, imageDraftIdentity, mode: submittedMode };
    attempts.set(id, attempt); sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); send.disabled = true;
    if (mediaDrafts.list(submittedDraft).length && !attempt.attachments) {
      const uploaded = [];
      for (const item of submittedImages) uploaded.push(await uploadDraftImage(item, chunk => request(`/api/workspace/streams/${id}/media`, chunk)));
      attempt.attachments = uploaded;
    }
    try { await request(`/api/workspace/streams/${id}/messages`, attempt); attempts.delete(id); clearSentDraft(submittedDraft, typed); for (const item of submittedImages) mediaDrafts.remove(submittedDraft, item.id); renderAttachments();
      if (projectId === submittedProject && navigationRevision === submittedNavigation) { if (input.value.trim() === typed) { input.value = ''; if (reply === submittedReply) { reply = undefined; renderReply(); } } await refresh(); await selectStream(id); }
    }
    finally { sessionStorage.setItem('workspace.pending', JSON.stringify([...attempts])); send.disabled = creatingModelChat || !!remoteSelection?.modelPending || remoteSelection?.stale === true || remoteSelection?.conversation?.readOnly === true; }
    } finally { if (ownsSendLock) { sendingDrafts.delete(submittedDraft); renderTargets(); } }
  })(); };
  input.onkeydown = event => { if (!slashCompletion.keydown(event) && sendsOnEnter(event)) { event.preventDefault(); composer.requestSubmit(); } };
  labelEnterKey(input); installTouchGestures();
  window.addEventListener('beforeunload', () => events?.close());
  const initialRoster = rosterRequest();
  // Start independent boot reads together. Attach a rejection handler while the state request is pending.
  void initialRoster.catch(() => {});
  await showWorkspace(true);
  const rosterLoaded = await refreshAgents(initialRoster);
  rosterReady = true;
  if (rosterDirty) invalidateRoster();
  await run(() => navigation.restore())();
  if (!rosterLoaded && !lastRoster) restoreRevision = navigationRevision;
  return true;
}
