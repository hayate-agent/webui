import { registerVoiceTurn, VOICE_COMMAND, VOICE_STATUS } from './voice-turn.mjs';

/** Native command context, also in RPC mode. Never turn /reload into model input. */
export default function rpcCommands(pi) {
 let session;
 const voice = registerVoiceTurn(pi, (ctx, receipt) => ctx.ui.setStatus(VOICE_STATUS, JSON.stringify(receipt)));
 pi.registerCommand(VOICE_COMMAND, {
  description: 'Internal WebUI Voice ingress',
  handler: async (args, ctx) => {
   let data;
   try { data = JSON.parse(args); } catch { return; }
   if (data && !voice(ctx, data)) ctx.ui.setStatus(VOICE_STATUS, JSON.stringify({ id: data.id, status: 'unavailable' }));
  },
 });
 pi.on?.('session_start', (_,ctx) => { session = ctx; });
 pi.on?.('session_shutdown', () => { session = undefined; });
 pi.events?.on('webui:command', event => {
  if (session && event.sessionId === session.sessionManager.getSessionId())
   session.ui.setStatus('webui:command', JSON.stringify(event.status));
 });
 pi.registerCommand('webui-rpc-reload', {
  description: 'Reload this PI runtime without replacing its session or process',
  handler: async (_args, ctx) => { await ctx.reload(); },
 });
}
