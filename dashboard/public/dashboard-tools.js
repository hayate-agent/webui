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
const HASHED = /^mcph_[0-9a-f]{16}_([A-Za-z0-9_]{1,50})$/;
const readable = name => name.replace(/^mcp__/, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50);

/** An agent sees a tool as `mcp__<server>__<tool>` in its own tool list; the dashboard lists it as
 *  `mcph_<hash>_<server>_<tool>` when server or tool is not a plain word (e.g. `mail-reports`). The agent then
 *  writes the name it knows and the Query renders "undefined". Resolve such a name to the dashboard tool whose
 *  readable end matches, but only when exactly one tool matches (never a guess between two). */
export function resolveToolAlias(names, requested) {
  if (typeof requested !== 'string' || !requested.startsWith('mcp__')) return undefined;
  const wanted = readable(requested);
  const hits = names.filter(name => HASHED.exec(name)?.[1] === wanted);
  return hits.length === 1 ? hits[0] : undefined;
}

export function createToolProvider({ tools = [], call, audit = () => {} }) {
  const provider = createAliasingMap();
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

// The renderer looks a tool up as `map[name]` and lists `Object.keys(map)` in its "not found" error; a Proxy keeps
// both, and answers an agent-side `mcp__…` name with the one matching dashboard tool.
function createAliasingMap() {
  return new Proxy({}, {
    get(target, key, receiver) {
      if (typeof key !== 'string' || Object.hasOwn(target, key)) return Reflect.get(target, key, receiver);
      const alias = resolveToolAlias(Object.keys(target), key);
      return alias ? target[alias] : undefined;
    },
  });
}
