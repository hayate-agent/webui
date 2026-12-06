/** Native command context, also in RPC mode. Never turn /reload into model input. */
export default function rpcCommands(pi) {
 pi.registerCommand('webui-rpc-reload', {
  description: 'Reload this PI runtime without replacing its session or process',
  handler: async (_args, ctx) => { await ctx.reload(); },
 });
}
