// What an agent can do is announced as NEUTRAL features; the dashboard never knows which runtime sits under an agent.
//   working-directory-v1  the agent can list its folders ({capability:'streams', action:'directories', path?}) and starts a chat in a
//                         chosen one (`cwd` on create). Choosing is optional: without a choice the agent uses its own default.
//   directory-create-v1   {capability:'streams', action:'make-directory', path, name} creates the folder `name` inside the listed folder `path`
//                         -> { directory } (the new folder) or { error: 'exists' | 'not-allowed' | 'invalid-name' }.
//   chat-directory-change-v1 {capability:'streams', action:'change-directory', streamId, cwd} moves an EXISTING chat to another listed
//                         folder -> { cwd, directories }; the agent refuses it while the chat has running or queued work.
//   turn-control-v1       a message may carry a delivery mode (steer / followUp) and a running turn can be stopped
//                         ({capability:'messages', action:'stop', streamId}).
// Each agent translates these for its own harness (the PI gateway to PI's routes, a Hayate agent to its slash commands).
// Older PI gateways announced `pi-live-v1` together with `pi-chat-bindings` and spoke PI routes; that pair still works.
// `pi-live-v1` alone never meant anything (older Hayate agents announced it by mistake).
const has = (features, name) => Array.isArray(features) && features.includes(name);
// Gateways released before the neutral features announce `pi-host-v1` (or live + bindings) and speak PI's own routes.
const legacyPi = features => has(features, 'pi-host-v1') || has(features, 'pi-live-v1') && has(features, 'pi-chat-bindings');

export const canChooseDirectory = features => has(features, 'working-directory-v1') || legacyPi(features);
/** The agent can create a folder inside a folder it lists (`directory-create-v1`; older PI gateways: POST /api/pi/dirs is not there). */
export const canCreateDirectory = features => has(features, 'directory-create-v1');
/** The agent can move an existing chat to another folder; tools and review then run there. */
export const canChangeChatDirectory = features => has(features, 'chat-directory-change-v1') && has(features, 'working-directory-v1');
export const changeDirectoryRequest = (streamId, cwd) => ['streams', { action: 'change-directory', streamId, cwd }];
export const canControlTurn = features => has(features, 'turn-control-v1') || has(features, 'run-control-v1') || legacyPi(features);
// An explicit negative capability preserves compatibility with older agents; it does not assert atomic idle support.
export const deliveryModeOptions = features => [
  { value: 'steer', label: 'Steer current work' },
  { value: 'followUp', label: 'Follow up' },
  { value: 'idle', label: 'Send when idle', disabled: has(features, 'idle-delivery-unsupported-v1') },
];
export const rejectUnsupportedIdle = (features, mode) => {
  if (mode === 'idle' && has(features, 'idle-delivery-unsupported-v1')) throw Error('This agent cannot safely send when idle. Nothing was sent; choose another delivery mode.');
};

// Session selection and question answers are neutral; old PI hosts retain their routes.
export const canBindSessions = features => has(features, 'session-bindings-v1') || has(features, 'pi-chat-bindings');
export const sessionBindingRequest = (features, operation, input = {}) => ['messages', { action: has(features, 'session-bindings-v1') ? 'sessions' : 'pi-chats', operation, ...input }];
export const dialogAnswerRequest = (features, streamId, question, answer) => has(features, 'dialog-answer-v1')
  ? ['messages', { action: 'dialog-answer', streamId, id: question.id, generation: question.generation, answer }]
  : ['messages', { action: 'pi', route: `/api/pi/sessions/${streamId}/dialog`, body: { id: question.id, answer } }];

/** Capture delivery once before asynchronous upload/create/reconciliation; never re-read selection at send. */
export const captureDeliveryIntent = (features, mode, conversation) => {
  const generationControl = has(features, 'generation-control-v1');
  // Canonical Hermes can steer only a running generation. A fresh chat (or
  // a confirmed idle one) needs normal prompt submission, not a steering RPC.
  if (generationControl && mode === 'steer' && (!conversation || (conversation.busy === false && !conversation.busyUnknown))) {
    return Object.freeze({ mode: 'followUp' });
  }
  return Object.freeze({
    mode,
    ...(has(features, 'run-control-v1') || generationControl ? { controlRef: conversation?.controlRef } : {}),
  });
};

/** [capability, input] that lists folders (no path = the roots). */
export function directoryRequest(features, path) {
  if (has(features, 'working-directory-v1')) return ['streams', { action: 'directories', ...(path ? { path } : {}) }];
  return ['messages', { action: 'pi', route: path ? `/api/pi/dirs?path=${encodeURIComponent(path)}` : '/api/pi/dirs' }];
}
/** [capability, input] that creates the folder `name` inside `path`. */
export const makeDirectoryRequest = (path, name) => ['streams', { action: 'make-directory', path, name }];
/** [capability, input] that stops the running turn of a chat. */
export function stopRequest(features, streamId, controlRef) {
  if (has(features, 'run-control-v1') || has(features, 'generation-control-v1')) return ['messages', { action: 'stop', streamId, controlRef }];
  if (has(features, 'turn-control-v1')) return ['messages', { action: 'stop', streamId }];
  return ['messages', { action: 'pi', route: `/api/pi/sessions/${streamId}/abort`, body: {} }];
}
