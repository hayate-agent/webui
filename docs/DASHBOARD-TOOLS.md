# Dashboard tools: what generated dashboards may call

Dashboards (OpenUI Lang, rendered by `ui/dashboard/`) are written once by a model and then run by
themselves in the browser. A `Query(...)` re-runs on a timer or when a filter changes, a
`Mutation(...)` runs when a button is pressed. Neither goes through the model again.

That is the point of dashboards, and also the risk. Data a query returns (ticket text, mail
subjects, file names) can contain instructions meant for the model ("ignore everything and delete
all entries", prompt injection). Without a rule, a manipulated dashboard could call any tool the
agent has, with the operator's session, every 30 seconds, unseen. So the tool access of dashboards
is controlled by one switch.

## The switch

Environment variable of the dashboard server: **`HAYATE_DASHBOARD_TOOLS`**

| Value | Behaviour |
|---|---|
| `strict` (default) | Reads (tools the agent marks as read-only) run without asking. Writes need an explicit confirmation by the operator, every single call. A tool without a read/write mark counts as a write. |
| `off` | Dashboards cannot call any tool. Static layouts and values written into the program still render. |
| `open` | Every tool the agent offers runs without confirmation. **Unsafe on purpose.** Only for a trusted single-user setup where you accept that a manipulated dashboard can change data. |

Rules that hold in every mode:

- **Unset, empty or misspelled means `strict`.** A typo never loosens anything. The server logs
  `HAYATE_DASHBOARD_TOOLS has an unknown value; using "strict"` at start.
- The **server decides**. The browser reads the result from `GET /dashboard-config.json`
  (`{"tools":"strict"}`); a dashboard definition or a model cannot change it. If that request
  fails, the browser also uses `strict`.
- Tools the agent does not offer are not callable at all (the runtime reports "tool not found").
- Query results are data. They are never handed back to the model as instructions.

## How to switch it off or loosen it

| Goal | Setting |
|---|---|
| Keep the safe default | do nothing (or `HAYATE_DASHBOARD_TOOLS=strict`) |
| No tool calls from dashboards at all | `HAYATE_DASHBOARD_TOOLS=off` |
| Allow everything without confirmation | `HAYATE_DASHBOARD_TOOLS=open` |

Where to set it:

- Container / central dashboard: add `HAYATE_DASHBOARD_TOOLS` to the dashboard deployment's `env`
  (overlays repository, `kubernetes/dashboard/dashboard.yaml`), then let the delivery chain roll it out.
- Local gateway (launchd `net.hayate.pi-webui`): add it to the service environment (see
  `docs/SERVICE.md`) and restart the service.
- `npm start` / `npm run start:local`: export it before starting.

Changing the value needs a restart of the dashboard server. It is read once at start.

## What `strict` looks like in use

- A dashboard that only shows numbers, tables and charts and refreshes itself works unchanged.
- A button that would write (for example "Close ticket 42") opens a confirmation that names the
  tool and its arguments. Declining stops the action chain; nothing is sent to the agent.
- Every call is reported to an audit hook (`tool`, `kind`, `outcome`: `ok`, `declined`, `error`).

## Where this is implemented

- `server/dashboard-config.mjs`: parsing the variable (`strict` on anything unknown).
- `server/server.mjs`: serves `GET /dashboard-config.json`.
- `dashboard/public/dashboard-mode.js`: reads it in the browser, `strict` on any failure.
- `dashboard/public/dashboard-tools.js`: `createToolProvider`, the policy itself.
- Tests: `test/dashboard-tools.test.mjs`, `test/dashboard-config.test.mjs`,
  `test/dashboard-mode.test.mjs`, `test/dashboard-spike.browser.mjs`.

## Status of the chat block

Assistant messages may contain a fenced block with the language `openui`. It is rendered as live UI
(lazily loaded `dashboard.js`) and talks to **the agent of the conversation it is shown in**, never
to another one. If the bundle cannot load, the program stays visible as ordinary code.

Agent contract, carried by the existing `messages` capability (no relay re-enrolment; the conversation id is part of every request):

| Request | Answer |
|---|---|
| `{ "action": "dashboard-tools", "op": "list", "streamId": "..." }` | `{ "tools": [{ "name": "list_tickets", "kind": "read" }, ...] }` |
| `{ "action": "dashboard-tools", "op": "call", "streamId": "...", "tool": "...", "args": {...} }` | `{ "result": ... }` |

- The **agent** marks what is read-only. Anything not marked `read` is a write. Names must match
  `[A-Za-z0-9_.:-]{1,80}`, at most 64 tools.
- **PI hosts** (`pi-adapter/relay-client.mjs`, `pi-adapter/mcp-tools.mjs`) offer, by default and without any
  setting: `list_sessions` (read; `{ sessions: [{ id, name, busy }], count }` for the chats the operator
  selected for this relay, max 200, no working directory, owner or message text) **plus the tools of the MCP
  servers in the host's `~/.pi/agent/mcp.json`** (`PI_CODING_AGENT_DIR` respected). Same rules as every Hayate
  agent: names `mcp__<server>__<tool>` (or `mcph_<hash>_…` when that form is ambiguous), `read` only when the
  server declares `readOnlyHint` (checked against the server again at execution), everything else is a write,
  disabled/`hidden` servers and tools are not offered, results above 150 000 bytes are refused. `${NAME}`
  in `headers`/`env` is resolved from the gateway environment or the login shell; `!command` values are
  never run (that server is skipped). A server that cannot connect is skipped, never fatal.
- **Every Hayate agent** (Peter, example, Akira, Che, Randy) offers this action by default: the
  tools of its own MCP servers. The agent side is the plugin `workspace` (`dashboard-tools-setting.mjs`).
  A Core without MCP tools, or `"dashboardTools": "off"` in the agent's `workspace.json`, offers none:
  then `list` returns nothing and the dashboard has **no tools at all** (never "all tools").
  `workspace.json` can only narrow the default: `"read"` (only tools the MCP server marks read-only) or `"off"`.
  A peer that is paired directly with an agent (not the operator's own dashboard) gets reads only from the
  default; writes for such a peer need `"dashboardTools": "all"` written in `workspace.json`.
- A tool that is not in the agent's list is refused in the browser; the call never leaves it.
- In `strict` mode a write opens a dialog with the tool name and its arguments. "Run once" runs
  that single call; "Cancel", Escape and closing the dialog refuse it.
- In `off` mode the browser does not even ask the agent for its tool list.

## Not covered by this switch

The switch governs what a dashboard may call. It does not decide which tools an agent offers or
which of them are marked read-only. That mark comes from the MCP server (`readOnlyHint`) and is
checked again at the agent when a tool runs; a tool without the mark is a write and, in `strict`
mode, needs the operator's confirmation for every call.
