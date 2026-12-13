// The install/run step the WebUI starts for an agent whose Work Items connection to THIS WebUI is missing, as if the
// operator had typed it. One text for every agent type (Hayate, PI, Hermes); connectors that announce
// `work-items-central-v1` do the same without a chat (AgentLink action `work-items-central`, operation `connect`).
// The server name is per WebUI (`work-items-<connection>`), so an agent in several WebUIs keeps one entry per WebUI.
export const serverName = connection => `work-items-${connection}`;

export function installPrompt({ code, endpoint, connection, label, mcpUrl, expiresAt }) {
  const name = serverName(connection);
  return `Connect this agent to the central Work Items of the WebUI "${label}" (connection ${connection}).

1. Hayate agent: make sure the backend plugin \`work-items\` is installed and active (enabled by default; install it from the plugin catalog if it is missing).
2. Exchange the single-use code (valid until ${new Date(expiresAt).toISOString()}) for this agent's access token:
   POST ${endpoint}  with JSON {"code": "${code}"}
   The answer contains "token" and "mcpUrl". Store the token like any other MCP credential; never put it into chat or logs.
3. Add one MCP server named exactly ${JSON.stringify(name)} (one entry per WebUI; never reuse another WebUI's entry):
   {"url": "${mcpUrl}", "headers": {"Authorization": "Bearer <token>"}}
   Hayate and PI: \`mcpServers\` in \`mcp.json\` of the agent directory (\`$PI_CODING_AGENT_DIR/mcp.json\`, default \`~/.pi/agent/mcp.json\`); Hayate with "exposure": "direct";
   Hayate loads MCP only when it is enabled for the instance: if \`settings.local.yaml\` has no \`mcp: enabled: true\` and no /mcp server was ever added, add it there.
   Hermes: \`mcp_servers\` in the profile's \`config.yaml\`. Keep every other entry; keep the file owner-only (0600).
4. Confirm now with one request (the MCP tools appear in your tool list from the next turn; Hayate and PI re-read mcp.json before each prompt):
   POST ${mcpUrl}  header Authorization: Bearer <token>, JSON {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "list_providers", "arguments": {}}}
   Connected when the answer has "result" with "isError": false.

The tools are the same as the local Work Items tools (projects, assignments, provider actions). Report only "Work Items connected" or the error.`;
}

/** What an assigned agent is told over AgentLink (a new chat in the agent, the same path for every agent type). */
export function assignmentPrompt({ connection, label, events }) {
  const name = serverName(connection);
  const lines = events.map(e => `- ${e.task.title} (${e.task.ref}${e.task.due ? `, due ${e.task.due}` : ''})`).join('\n');
  return `New Work Items assignments in the WebUI "${label}":\n${lines}\n\nRead each task with get_task of the MCP server ${JSON.stringify(name)}, work on it and update it there (comments via invoke_provider_action internal.add_comment, completion via complete_task).`;
}
