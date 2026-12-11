// Connects a dashboard block to the agent it belongs to (see docs/DASHBOARD-TOOLS.md).
// Agent side contract, carried by the existing `messages` capability (so no relay re-enrolment):
//   { action: 'dashboard-tools', op: 'list', streamId }              -> { tools: [{ name, kind: 'read' | 'write' }] }
//   { action: 'dashboard-tools', op: 'call', streamId, tool, args }  -> { result }
// The agent marks what is read-only. Without the capability, or when the list fails, a dashboard has
// NO tools (never "all tools"). The call always goes through the owner/session-bound request path.
import { resolveToolAlias } from './dashboard-tools.js';

const MAX_TOOLS = 64;

export function cleanToolList(value) {
  const list = Array.isArray(value?.tools) ? value.tools : [];
  const seen = new Set(); const out = [];
  for (const tool of list) {
    if (out.length >= MAX_TOOLS) break;
    if (typeof tool?.name !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(tool.name) || seen.has(tool.name)) continue;
    seen.add(tool.name); out.push({ name: tool.name, kind: tool.kind === 'read' ? 'read' : 'write' });
  }
  return out;
}

/** Returns { tools, call, discoveryFailed }. A failed list never grants tool access. */
export async function connectDashboardTools({ request, agentId, streamId }) {
  if (typeof request !== 'function' || !agentId || !streamId) return { tools: [], discoveryFailed: false, call: async () => { throw new Error('no agent'); } };
  let tools = [];
  let discoveryFailed = false;
  try {
    const response = await request('messages', { action: 'dashboard-tools', op: 'list', streamId });
    if (Array.isArray(response?.tools)) tools = cleanToolList(response);
    else discoveryFailed = true;
  } catch { discoveryFailed = true; }
  const call = async (requested, args) => {
    // Apps (`useTool`) call by name directly; an agent-side `mcp__…` name reaches its one hashed dashboard tool.
    const tool = tools.some(entry => entry.name === requested) ? requested : resolveToolAlias(tools.map(entry => entry.name), requested);
    if (!tool) throw new Error(`Unknown dashboard tool ${requested}`);
    // `readOnly` lets the call travel the polling read path; the agent refuses it unless the tool is a declared read.
    const readOnly = tools.find(entry => entry.name === tool)?.kind === 'read';
    const response = await request('messages', { action: 'dashboard-tools', op: 'call', streamId, tool, args: args ?? {}, ...(readOnly ? { readOnly: true } : {}) });
    return response?.result;
  };
  return { tools, call, discoveryFailed };
}
