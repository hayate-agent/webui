// The Pi owner, not the dashboard's visible history, attests Voice replies.
export const VOICE_FEATURE = 'voice-turn-v1';
export const VOICE_COMMAND = 'webui-rpc-voice-turn';
export const VOICE_STATUS = 'webui:voice-turn';
export const VOICE_INPUT = 'webui-voice-input';
export const VOICE_BRIEF = 'For this turn, reply in the user’s language with at most two short plain-text sentences and 35 words. Put necessary details in the visible chat. Do not speak or reveal hidden context, reasoning or credentials. Do not claim unverified success.';
export const voiceId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const voicePrompt = (id, text) => voiceId(id) && typeof text === 'string' && text.trim() && text.length <= 2000 && !/^\s*\//.test(text);
const fallback = 'Die ausführliche Antwort steht im Chat.';

export function voiceReply(branch, id, aborted) {
 if (aborted) return { status: 'unavailable' };
 // A fork/compaction or an additional user input must never make the next
 // assistant message look like an exclusive reply to this Voice contribution.
 const index = branch.findLastIndex(row => row.type === 'custom_message' && row.customType === VOICE_INPUT && row.details?.id === id);
 if (index < 0) return { status: 'unavailable' };
 let final;
 for (const row of branch.slice(index + 1)) {
  if (row.type === 'branch_summary' || row.type === 'compaction' || row.type === 'custom_message' || row.message?.role === 'user') return { status: 'unavailable' };
  if (row.type === 'message' && row.message?.role === 'assistant') final = row;
 }
 if (!final?.id || final.message.stopReason !== 'stop' || !Array.isArray(final.message.content) || final.message.content.some(block => block.type === 'toolCall')) return { status: 'unavailable' };
 const text = final.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
 return text.trim() ? { status: 'completed', messageId: final.id, text: text.length > 240 ? fallback : text } : { status: 'unavailable' };
}

/** A single reserved Voice contribution in the owning Pi process. */
export function registerVoiceTurn(pi, emit) {
 let current;
 pi.on('session_shutdown', () => { current = undefined; });
 pi.on('before_agent_start', event => {
  if (!current || event.messageType !== 'custom' || event.message?.customType !== VOICE_INPUT || event.message.details?.id !== current.id) return;
  current.started = true;
  // Use turn-scoped system context, not text stored as part of the transcript.
  const options = event.systemPromptOptions;
  if (options && Array.isArray(options.promptGuidelines)) options.promptGuidelines.push(VOICE_BRIEF);
  else return { systemPrompt: event.systemPrompt + '\n\n' + VOICE_BRIEF };
 });
 pi.on('message_start', (event, ctx) => {
  if (!current?.started || !['user', 'custom'].includes(event.message?.role)) return;
  if (event.message.role !== 'custom' || event.message.customType !== VOICE_INPUT || event.message.details?.id !== current.id || current.admitted) {
   current.mixed = true;
   return;
  }
  current.admitted = true;
  emit(ctx, { id: current.id, status: 'admitted' });
 });
 pi.on('ui_prompt_start', (_event, ctx) => {
  if (current?.started) emit(ctx, { id: current.id, status: 'approval' });
 });
 pi.on('agent_settled', (event, ctx) => {
  const turn = current;
  if (!turn?.started) return;
  current = undefined;
  emit(ctx, { id: turn.id, ...voiceReply(ctx.sessionManager.getBranch(), turn.id, event.aborted || turn.mixed || !turn.admitted) });
 });
 return (ctx, { id, text }) => {
  if (current && !current.started && current.until < Date.now()) current = undefined;
  if (!voicePrompt(id, text) || current || !ctx.isIdle()) return false;
  current = { id, until: Date.now() + 15000, started: false };
  try { pi.sendMessage({ customType: VOICE_INPUT, content: text, display: true, details: { id } }, { triggerTurn: true }); }
  catch { current = undefined; return false; }
  return true;
 };
}
