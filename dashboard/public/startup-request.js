export { sidebarState } from './sidebar-state.js';
export { choiceToSend, modelOutcome, readBackOutcome, handoverMessage } from './new-chat-model.js';

const FAILURE = {
  limit: 'The PI host has reached its live-chat limit. Existing chats are still running.',
  forbidden: 'This workspace is not allowed on the PI host.',
  invalid: 'The PI host rejected the workspace selection.',
  'startup-failed': 'PI could not start this conversation. No message was sent; your draft is retained and retry starts it again.',
  'owner-unavailable': 'PI startup needs reconciliation. Your draft is retained; retry checks the same conversation, not a new one.',
  'preview-failed': 'PI could not read the model defaults. No conversation or message was submitted.',
};

/** Each call is short. Only readiness is polled, never a productive message.
 * `input` retains the exact same idempotency key after timeout/navigation/retry.
 */
export async function awaitStartup(request, input, { notify = () => {}, current = () => true, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, maxWaitMs = 120000 } = {}) {
  const deadline = now() + maxWaitMs;
  for (;;) {
    if (!current()) throw Object.assign(Error('Startup continues on the PI host. Return to this draft to check it; nothing was resent.'), { code: 'navigation-changed' });
    const result = await request(input);
    if (!current()) throw Object.assign(Error('Startup continues on the PI host. Return to this draft to check it; nothing was resent.'), { code: 'navigation-changed' });
    if (!result?.status || result.status === 'ready') return result;
    if (result.status !== 'starting' && result.code !== 'preview-busy') throw Error(FAILURE[result.code] ?? 'PI could not complete startup. Your draft is retained; nothing was sent.');
    notify('PI is starting… Your message is retained and will be sent only after the conversation is ready.');
    if (now() >= deadline) throw Error('PI is still starting. Your draft is retained; retry checks the same startup. No message has been sent.');
    await sleep(Math.min(2000, Math.max(250, result.retryAfterMs ?? 500)));
  }
}
