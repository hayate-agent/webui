# Hayate WebUI

Independent web dashboard and presentation gateway for Hayate agents. This is a
separate project: no Core imports, agent runtime, project store, vault or model
execution is embedded in the ordinary image. Optional [speech input](docs/SPEECH.md)
supports configured local/remote STT and a separate local-inference image variant;
it only transcribes into chat drafts. The existing agent API remains authoritative for
identity, workspaces, credentials, pairing and durable message acceptance.

## Run locally

Requires Node >=22.19:

```sh
npm ci --ignore-scripts
npm run build
HAYATE_AGENT_URL=https://agent.example.org \
HAYATE_DASHBOARD_ORIGIN=http://127.0.0.1:3210 npm start
```

The gateway validates the browser against the dashboard's canonical Host/Origin,
then forwards to the configured agent API's canonical Host/Origin. Only `/api/*`
is forwarded, without browser-selected upstreams, redirect following, forwarded-user
trust or TLS bypass. Authentication uses the backend's HttpOnly session cookies.

For network use set `HAYATE_DASHBOARD_HOST`, `HAYATE_DASHBOARD_ORIGIN` (HTTPS),
`HAYATE_TLS_KEY_FILE` and `HAYATE_TLS_CERT_FILE`. For an internal backend connection
with a public certificate set `HAYATE_AGENT_TLS_NAME` and `HAYATE_AGENT_ORIGIN`
to that API's canonical HTTPS origin. The upstream connection URL may be an
internal service address, but its certificate remains verified against the
configured canonical name. No identity or access-token logic is copied here. No permissive CORS or remote HTTP.

## Separate frontend and API gateway

The existing combined startup is still supported. For independently built and
operated services under one public browser origin, see the
[split deployment guide](docs/SPLIT-DEPLOYMENT.md). For desktop and mobile apps,
see the [native client contract v1](docs/NATIVE-CLIENT-V1.md).

## Connect PI, Hermes and browsers

**Step-by-step guide for operators:** [Connect an agent to the WebUI](docs/CONNECT-AGENTS.md)
lists, for Hayate, Pi and Hermes agents, exactly what to click and type, which
overlay and plugins are needed, and what to do when a step fails.

- **Hayate agents:** paste the invitation prompt. The first time, send
  `/sudo <code>` (only if configured), `/component install agent-link latest
  relay=https://<dashboard>` and `/restart` in the agent's chat, then paste the
  prompt again and approve. Needs Core 0.1.531 or newer; no GitOps change.
- **PI sessions:** use the [local adapter](docs/PI-ADAPTER.md) on your workstation,
  or [pair a PI host](docs/CENTRAL-PI.md) with the central dashboard through the
  authenticated outbound AgentLink connection. The adapter keeps PI's native
  runtime and history; remote use does not expose a local PI HTTP port.
- **Live conversations:** compatible backends deliver workspace updates through
  WebSocket deltas, with bounded HTTP recovery/fallback. The separate Local PI
  panel uses SSE; older compatibility views can still poll.
- **Hermes sessions:** the initial [native Hermes connector](docs/HERMES-ADAPTER.md)
  uses the shared Hermes gateway and outbound AgentLink, including the existing
  right-hand Agent Board for main work, todos, tools and subagents. In **Agents →
  Invite outbound agent**, select **Hermes** and paste the generated setup prompt
  into that agent. It configures and enrolls its own connector; you approve the
  incoming connection. No manual connector preconfiguration. Requires matching
  typed-invitation backend support. It is not an OpenAI-provider integration.
- **Browser automation:** the separate [Hayate Browser Extension](https://github.com/hayate-agent/browser-extension)
  has a [v0.1.0 pre-release](https://github.com/hayate-agent/browser-extension/releases/tag/v0.1.0)
  with Chromium and Firefox ZIPs and checksums. Install manually and pair it with
  an agent's `browser-bridge` plugin. This is not a Chrome Web Store or signed
  Firefox/AMO release; the dashboard itself is not a browser extension.

## Dashboard title and app installation

1. In the dashboard, open **Workspace settings → Appearance → Dashboard identity**.
2. Enter a **Dashboard title** and select **Save titles**. This changes the dashboard header and both `name` and `short_name` in the install manifest. **Browser tab title** is separate. Clear **Dashboard title** to restore the default app name `Hayate`.
3. While signed in, reload the dashboard, then choose **Install** from the browser menu. On Brave for Android, the install dialog reads its name from the manifest and does not let you edit it. **Create shortcut** is a different action and can offer an editable label.

The manifest uses the server-backed settings of the account signed in on this dashboard. If the manifest request has no valid session, or preferences are available only in the browser, it uses `Hayate`. The browser controls the label of an existing installation; a saved title does not guarantee that the old icon will be renamed.

Install dashboards on different origins (for example different hostnames) separately. Renaming a dashboard does not change its app ID or create another app on the same origin.

## Speech input

Open **Workspace settings → Spracheingabe / Speech input** to configure an
OpenAI-compatible or whisper.cpp endpoint and enable the microphone beside Send.
Record, stop, review the transcribed draft, then send normally. Provider keys stay
server-side. Optional local CPU models can be downloaded from the same settings
when the local runtime is enabled. Leave language on **Automatisch** for German
and English instead of forcing German. See [setup, persistence and local model downloads](docs/SPEECH.md)
and the [model comparison / optional deployment profiles](docs/SPEECH-MODELS.md)
(Whisper, Parakeet v3, Qwen3-ASR and smaller alternatives; availability and
mixed-language limitations are explicit). TTS is not enabled by this feature.

## Voice conversations

Open an existing chat and select **Sprachgespräch** (the waveform next to
Send, not the dictation microphone). Allow microphone access and speak; the
selected chat receives the contribution and the dashboard reads back its brief
answer. Speak over playback to interrupt it. Select **Beenden** or press Escape
to close the microphone and speaker; already submitted work stays in the chat.
The waveform explains when the chat or its speech service is not ready.

## Tests and deployment

```sh
npm run build
npm test
npx playwright install chromium
npm run test:browser
```

`Dockerfile` builds and runs only this dashboard. GitHub CI tests builds, HTTP
security and the browser independently of Core. The tag-triggered release
workflow builds `ghcr.io/hayate-agent/webui:<tag>` plus the operator-selectable
`stable` channel; a published source snapshot is not itself a tagged release.
See [GitHub releases](https://github.com/hayate-agent/webui/releases) for available
versions. For deployment,
`compose.yaml` shows explicit TLS/backend configuration. It is published and deployed
independently from Core and backend plugins; an agent does not require a new Core
image just to receive a frontend fix. Dependency lockfiles make builds reproducible;
this does not require each agent to pin a matching dashboard revision.

The frontend checks API/service capabilities. Backend state, approvals and history
remain with their owning agent. A disconnected or incompatible API must fail
explicitly; productive requests are never automatically retried.

## Messaging and backend integrations

Hayate also supports Matrix and an optional [Slack Socket Mode gateway](https://github.com/hayate-agent/plugins/blob/main/docs/slack-gateway.md).
Slack provides DMs, mention-engaged channel threads and file/image transfer;
Matrix supports DMs/rooms and encrypted conversations. These gateways run on the
agent, not inside this dashboard. Configure their credentials and conversation/access
policies on that host. Installing the WebUI neither enables a messaging gateway
nor imports its history into the dashboard; Slack does not implement history import
or interactive approvals.

AgentLink, AgentHub, workspace, identity and credentials are installed on the
agent from the [Plugins project](https://github.com/hayate-agent/plugins).
AgentLink supports separately paired Hayate agents and the outbound connection
used by the PI adapter; PI's runtime and history remain owned by its host.
Browser automation additionally needs Plugins' `browser-bridge` and the separate
extension. This dashboard references backend APIs rather than bundling their
implementations. See [project boundaries](docs/BOUNDARIES.md).
