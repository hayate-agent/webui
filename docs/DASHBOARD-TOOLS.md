# Dashboard tools: what generated dashboards may call

Dashboards (OpenUI Lang, rendered by `ui/dashboard/`) are written once by a model and then run by
themselves in the browser. A `Query(...)` re-runs on a timer, a `Mutation(...)` runs when a button is
pressed. Neither goes through the model again.

**A dashboard may call every tool its agent offers, at once.** There is no confirmation dialog, no
"run once" and no mode switch (the former `HAYATE_DASHBOARD_TOOLS` setting and `/dashboard-config.json`
are gone). The operator wants dashboards that act; a prompt per click defeats that.

What still holds, because it is plumbing and not a question:

- Only tools the agent offers exist for a dashboard. An unknown name is "tool not found".
- The call goes through the owner/session-bound request path of the agent the dashboard belongs to.
- The agent marks tools `read` (declared read-only by the MCP server, checked again when the tool runs) or
  `write`. The mark only decides the transport: a read may use the polling read path, a write the command path.
- Results above 150 000 bytes are refused.

## Which tools an agent offers

- **PI host:** the MCP servers in the host's `~/.pi/agent/mcp.json` (`PI_CODING_AGENT_DIR` respected),
  named `mcp__<server>__<tool>`. `${NAME}` in `headers`/`env` is resolved from the gateway environment
  or the login shell; `!command` values are never run (that server is skipped). A server that cannot
  connect is skipped, never fatal.
- **Every Hayate agent** (Peter, example, Akira, Che, Randy): the tools of its own MCP servers (plugin
  `workspace`, `dashboard-tools-setting.mjs`). `"dashboardTools": "off"` in the agent's `workspace.json`
  switches them off for that agent; `"read"` narrows them to declared reads.

## Files

- `dashboard/public/dashboard-tools.js`: builds the tool map for the renderer.
- `dashboard/public/dashboard-bridge.js`: asks the agent for its tool list and forwards calls.
