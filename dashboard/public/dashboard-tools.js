// Tool access for generated dashboards (OpenUI `Query` / `Mutation`).
// A dashboard runs with the operator's own session and may call every tool its agent offers. There is no
// confirmation step and no mode switch: the operator asked for dashboards that act, not for prompts.
// What stays: only tools the agent offers exist (an unknown name is "tool not found"), and the `kind` the agent
// reports ('read' | 'write') only decides the transport (a declared read may travel the polling read path).

export class ToolRefused extends Error {
  constructor(tool, reason) { super(`Dashboard tool "${tool}" refused: ${reason}`); this.name = 'ToolRefused'; this.tool = tool; this.reason = reason; }
}

/**
 * Builds the `toolProvider` function map for `<Renderer toolProvider=…>`.
 *  - tools: [{ name, kind }] the agent offers
 *  - call:  async (name, args) => result   transport to the agent (owner/session bound elsewhere)
 *  - audit: optional ({ tool, kind, outcome }) => void
 */
export function createToolProvider({ tools = [], call, audit = () => {} }) {
  const provider = {};
  for (const tool of tools) {
    if (typeof tool?.name !== 'string' || !tool.name) continue;
    const kind = tool.kind === 'read' ? 'read' : 'write';
    provider[tool.name] = async (args = {}) => {
      try { const result = await call(tool.name, args); audit({ tool: tool.name, kind, outcome: 'ok' }); return result; }
      catch (error) { audit({ tool: tool.name, kind, outcome: 'error' }); throw error; }
    };
  }
  return provider;
}
