// MCP endpoint (Streamable HTTP, JSON responses) of the central Work Items service: the agent → dashboard direction.
// Every Hayate, Hermes or PI agent adds it as an ordinary MCP server; the tool names, descriptions, schemas and
// `{ ok, ... }` results are the plugin's `plugin_work_items_<op>` tools, only without the plugin prefix.
import { ops } from './contract.mjs';

export const MCP_PROTOCOL = '2025-06-18';
export const mcpTools = () => Object.entries(ops).map(([name, [description, inputSchema]]) => ({ name, description, inputSchema }));
const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const error = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** One JSON-RPC message from an authenticated agent principal; returns the response or undefined for notifications. */
export async function mcpMessage(service, principal, message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return error(message?.id, -32600, 'Invalid request');
  const { id, method, params } = message;
  if (id === undefined) return undefined; // notifications/initialized and friends
  if (method === 'initialize') return reply(id, { protocolVersion: MCP_PROTOCOL, capabilities: { tools: { listChanged: false } },
    serverInfo: { name: `hayate-work-items-${service.connection}`, version: '1' },
    instructions: `Work Items of the WebUI "${service.label}" (connection ${service.connection}). Same operations and references as the local Work Items tools.` });
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: mcpTools() });
  if (method === 'tools/call') {
    const name = params?.name, input = params?.arguments ?? {};
    if (typeof name !== 'string' || !Object.hasOwn(ops, name)) return error(id, -32602, 'Unknown tool');
    const result = await service.tool(principal, name, input);
    return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok !== true });
  }
  return error(id, -32601, 'Method not found');
}
