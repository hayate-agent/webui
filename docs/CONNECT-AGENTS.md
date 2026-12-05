# Connect an agent to the WebUI: step by step

This page lists exactly what to do for each agent type. You do not need to remember
anything: the dashboard generates a prompt for the agent, and the agent tells you
when you have to type something yourself.

| Agent type | What you do | What the agent does itself |
| --- | --- | --- |
| **Hayate** | Paste the prompt. Then, once, send 2–3 commands in the agent's chat (shown below), and paste the prompt again. Approve. | Connects and reports back. |
| **Pi** | Paste the prompt. Approve. | Installs the WebUI connector on its host, pairs and starts it as a user service. |
| **Hermes** | Paste the prompt. Approve. | Finds its profile and gateway, installs the connector, pairs and starts it as a user service. |

In all three cases the connection is outbound from the agent to the dashboard's
normal HTTPS address. The agent needs no open port, no NAT rule and no VPN.

## 0. Once: the central dashboard

You need a running central dashboard. It consists of:

- **A central Hayate agent (the backend).** It needs the relay plugins from the
  plugins overlay, in this order:
  - `credentials/index.mjs`
  - `workspace/index.mjs`
  - `agent-link/index.mjs`
  - `agent-link/relay.mjs`
  - `agent-hub/index.mjs`
  - `dashboard-api/index.mjs`

  It also needs `agent-link-relay.json` = `{"origin":"https://<dashboard>"}` and
  `agent-hub.json` = `{"adapters":["hayate","hayate-wss"]}`. Details are in the
  Plugins project, `docs/agent-link-websocket.md` → *Central instance*.
- **This WebUI**, deployed with a verified HTTPS upstream to that backend (see the
  [README](../README.md) and [SERVICE.md](SERVICE.md)).

Check: the WebUI shows **Agents → Invite outbound agent**. If the button is
missing, the backend lacks the `hayate-wss` adapter or the relay plugins.

## 1. For every agent: create the invitation

1. Open **Agents → Invite outbound agent**.
2. Choose the **Agent type** (*Hayate*, *Pi* or *Hermes*) and a display name.
3. Click **Copy prompt**. The prompt already contains the dashboard address and a
   single-use, short-lived invitation code. Do not save it anywhere else.
4. Paste the prompt as a normal message into that agent's chat or terminal.

If the code has expired, create a new invitation. Never reuse an old prompt.

## 2a. Hayate agents

**Requirements:** Hayate Core **0.1.531 or newer**. Check with `/update check`;
update with `/update` if needed. Kubernetes agents get new Core versions through
their normal rollout.

The first time, the agent answers that it does not yet have the WebUI connection
component. It lists the commands to send. Send them **in that agent's chat, one
message each**:

```text
/sudo 123456
/component install agent-link latest relay=https://<your-dashboard>
/restart
```

- `/sudo 123456`: your current 6-digit code from the authenticator app. **Skip
  this line** if this agent has no `/sudo` configured (then every admin is
  automatically superadmin). It is configured only if someone ran
  `hayate-agent sudo setup` for this agent.
- `/component install …`: downloads the newest released plugins overlay, verifies
  it and installs the WebUI connection (`credentials`, `workspace`,
  `agent-link/outbound`). `relay=` is the dashboard's HTTPS address, exactly as in
  the prompt (for example `https://dashboard.example.org`).
- `/restart`: loads the component. Wait for the agent's "ready" message.

Then **paste the same prompt again**, or create a new invitation if the code has
expired. The agent now connects and reports back. Continue with step 3.

This also works for agents whose configuration is read-only, for example a
Kubernetes ConfigMap: no GitOps change is needed. The installation survives
restarts and updates. Useful commands later:

| Command | Purpose |
| --- | --- |
| `/component status` | What is installed, which release, state (`pending`, `active`, `disabled`). |
| `/component install agent-link latest relay=…` | Update to the newest overlay release. Then `/restart`. |
| `/component remove agent-link` | Remove it. Then `/restart`. |

**When something goes wrong:**

| Message | Cause and fix |
| --- | --- |
| `/component` is unknown | The Core is too old. Send `/update` (or have the deployment updated), then retry. |
| "needs /sudo" / not authorized | Send `/sudo <code>` first. The elevation lasts 15 minutes. |
| "Component installation is disabled" | The installation sets `components.enabled: false`. Its owner must add the plugins listed in section 0 for the target (`credentials`, `workspace`, `agent-link/outbound`) to the installation's `plugins` list plus `agent-link-outbound.json`. See `docs/agent-link-websocket.md` → *Target agent* in the Plugins project. |
| `/component status` shows `disabled` | The component failed to start twice and was switched off automatically, so the agent never crash-loops. Install it again (or `remove` it) and `/restart`. |

## 2b. Pi agents

**Requirements on the Pi host:** Node ≥ 22.19 and an installed `pi`.

Paste the prompt into Pi. Pi does everything itself:
- it clones this WebUI;
- it writes `~/.pi/webui.json`;
- it installs the connector;
- it pairs once;
- it starts the connector as a user service.

You do not edit JSON. Pi asks you only when something is genuinely ambiguous.
Terminals that were already open may need `/reload` at an idle moment; Pi tells
you if so. Pi itself is not restarted.

Reference/troubleshooting only (what the prompt does): [CENTRAL-PI.md](CENTRAL-PI.md),
`npm run pi:install-connector`, `npm run pi:pair -- <config> --code-stdin`,
`npm run service -- status <config>`.

## 2c. Hermes agents

**Requirements on the Hermes host:** Node ≥ 22.19 and a running Hermes gateway.

Paste the prompt into the Hermes agent. Hermes does everything itself:
- it finds its own profile and gateway;
- it writes the connector configuration;
- it pairs once;
- it installs the connector as a user service.

If the gateway's native API is still disabled (common on older profiles), the agent
also handles that on its own:
- it enables the API in its own profile `.env`, on loopback only (`127.0.0.1`), with
  a locally generated key that never leaves the host;
- it then restarts its own gateway gracefully, as its very last step. The current
  turn finishes first.

You do not need to approve this gateway change or restart. Approving the incoming
connection (step 3) is still yours. After the restart the connector
connects by itself; it waits for the API. The key stays on the host, and other
profiles are not touched.

Reference/troubleshooting only: [HERMES-ADAPTER.md](HERMES-ADAPTER.md),
`npm run hermes:pair -- <config> --code-stdin`,
`npm run hermes:service -- status <config>`.

## 3. For every agent: approve

Back in the WebUI: **Agents → Refresh incoming connections**. Check the name and
the requested permissions, then click **Approve and register**. Only now is the
agent registered. Opening a connection alone grants nothing.

Then pick the agent in the WebUI and start or open a chat.

## Disconnect

Remove the agent under **Agents**. This revokes its connection immediately. History
and work already accepted remain with the agent. On a Hayate agent you can also send
`/agent-link-outbound disconnect`, or remove the component as described above.
