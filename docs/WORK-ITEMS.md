# Central Work Items

The WebUI backend owns one central Work Items service (`server/work-items/`). Every agent connected to that WebUI (Hayate, Hermes, PI) uses the same tools as the local Work Items plugin: projects, tasks, assignments and provider actions.

## One WebUI = one connection

- **Connection ID.** The connection ID is `webui-<first 16 hex of sha256(instance ID)>`. The instance ID is `HAYATE_WEBUI_INSTANCE_ID`, or the `instance-id` file created once in the data directory. There is no fixed name such as `webui-central`.
- **Scoping.** Each connection is one storage scope. Data, grants, enrollment codes, ACLs and assignment events never cross scopes, even when several WebUIs share one store.
- **One MCP entry per WebUI.** An agent registers a separate MCP server per WebUI it belongs to, named `work-items-<connection>`.

## Storage

- **Default location.** SQLite at `$HAYATE_WEBUI_DATA_DIR/work-items.sqlite` (default `~/.local/state/hayate-webui`), with mode `0600` and WAL journaling. In the container, `compose.yaml` keeps this directory on the `webui-data` volume, so data and the instance ID (and with them the connection ID) survive image updates despite `read_only: true`.
- **Exchangeable backend.** The backend is behind `server/work-items/storage.mjs`, which defines the interface and the `memory` and `sqlite` backends. `registerStorageBackend(name, factory)` adds another backend; `startCentralWorkItems({ backend })` selects it.
- **Pruning.** At start and then hourly, the service removes:
  - completed tasks after 90 days;
  - assignment events after 30 days;
  - expired grants and enrollment codes.
- **Failure handling.** A broken store leaves Work Items unavailable (HTTP 503); the dashboard keeps running. `HAYATE_WORK_ITEMS=0` switches the service off.

## Access (project ACLs)

- **Principals.** An ACL lists principals with permissions:
  - Principals: `operator`, `agents` (every connected agent), `agent:<id>`.
  - Permissions: `read`, `write`, `assign`, `manage`.
- **Default.** A project without an ACL gives every connected agent all permissions.
- **Membership.** An agent removed from the WebUI roster has no rights. The operator always has all of them.
- **Viewing and editing.**
  - Agents use the provider actions `webui.get_project_acl` and `webui.set_project_acl` (`invoke_provider_action` on a project; listed by `describe_capabilities`).
  - The operator uses `GET`/`POST /api/work-items/v1/projects/<id>/acl`.
  - An empty entry list restores the default.

## Both directions

- **Agent to WebUI.** MCP (Streamable HTTP, JSON) at `POST /api/work-items/v1/mcp` with `Authorization: Bearer <grant>`. Tool names, schemas and `{ ok, ... }` results are the plugin's, without the plugin prefix.
- **Automatic setup.** For agents announcing `work-items-central-v1`, the signed-in dashboard requests setup on the WebUI backend. The backend passes a short-lived, agent-bound code over the existing AgentLink `messages` capability (`work-items-central`, `operation: connect`). It does not expose the code to the browser or open a setup chat, and reports success only after the agent redeems the invitation and confirms setup. A failed automatic attempt can retry without re-registering the agent.
- **Manual setup.** In Administration an operator can generate a matching setup prompt and one-time code for a registered agent, for example when it runs an older connector. Creating a manual invitation itself does not connect the agent or send a chat.
- **Headless sync.** Configure `HAYATE_WORK_ITEMS_MACHINE_GRANT_FILE` with this WebUI's separately revocable grant issued on the agent API (`POST /api/workspace/work-items/machine-grants`). The WebUI then uses its grant rather than an operator cookie for roster, native enrollment, the legacy first-setup run and assignment delivery. Without a configured grant, the signed-in dashboard remains the fallback. A failed or malformed roster is not an empty roster and does not disconnect agents.
- **Assignments.** The WebUI delivers one typed event at a time (event ID and task reference only). The agent API builds the message and derives stable chat and message IDs from the WebUI, target and event. The WebUI acknowledges only after acceptance, which is not the agent's answer. Agents can also pull assignments with `list_assignment_events`.

## HTTP

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /status` | operator | connection, storage, agents with `connected` / `push` |
| `POST /ops/<op>` | operator | any plugin operation as the operator |
| `GET`/`POST /projects/<id>/acl` | operator | view / replace an ACL |
| `POST /agents/<id>/connect` | operator | automatic setup through the existing AgentLink |
| `POST /agents/<id>/enrollment` | operator | matching setup prompt and single-use code (10 min) |
| `POST /agents/<id>/install` | operator | legacy compatibility: install/run prompt when due |
| `GET`/`POST /deliveries` | operator | pending assignment pushes / acknowledgement |
| `POST /enroll` | agent | `{ code }` → `{ connection, label, mcpUrl, token, expiresAt }` |
| `POST /mcp` | agent | MCP JSON-RPC |

- **Operator routes** require the signed-in WebUI session; they are checked like speech input.
- **Agent routes** are machine requests; any browser cookie or origin gets 403.

Tests: `test/work-items-central.test.mjs`.
