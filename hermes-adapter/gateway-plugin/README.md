# Hayate WebUI Gateway plugin

A Hermes **platform plugin**, not a Hermes source patch. The existing gateway
owns authorization, slash commands, command confirmations, skills, ordinary turns
and session history. No CLI/TUI sidecar or second agent runtime is launched.

## Compatibility

Requires Hermes' supported `PluginContext.register_platform`, `PluginContext.state`,
`BasePlatformAdapter` processing callbacks and authenticated, profile-scoped
`POST /p/<profile>/api/platforms/<platform>/events` callback dispatch, plus session
history resources. Tested with the real GatewayRunner at Hermes source revision
`99721dca` (local compatibility test); deployed-host compatibility must be verified
separately. This is not a claim that every Hermes release implements these APIs.
The connector refuses an absent/incompatible plugin. No runtime patch fallback.

Native gateway commands are forwarded without a WebUI command allowlist. Hermes
still owns supported-command resolution, native busy policies, permission checks
and confirmation prompts. A native refusal is not silently converted into a
model prompt. Commands unavailable in the gateway remain unavailable here.

## Install (public repository, no private Forgejo access)

Review and pin an immutable **public GitHub commit**, then install with Hermes:

```sh
hermes --profile YOUR_PROFILE plugins install \
  'https://github.com/hayate-agent/webui.git#hermes-adapter/gateway-plugin' \
  --ref PUBLIC_40_CHARACTER_COMMIT_SHA --yes-deps --enable
```

This plugin adds no Python dependencies. The Hermes installer records the public
source and revision. Do not copy files into Hermes' source tree.

In that profile's `config.yaml`, merge (do not replace unrelated platforms):

```yaml
platforms:
  hayate_webui:
    enabled: true
    extra:
      allow_from:
        - hayate-webui-owner
```

The explicit allowlist is mandatory. Requests also require that profile's existing
`API_SERVER_KEY`; a different profile's key is not a fallback. This key is an
owner credential: anyone holding it can submit commands as the WebUI owner. Keep
the API loopback-only or on an explicitly trusted network; never expose it publicly.
The plugin registers no extra listening port. Restart the **existing gateway**
using its supported service manager after checking for active work. A multiplexed
gateway restart affects its other profiles too; coordinate it deliberately.

Use a current public WebUI checkout and explicit connector configuration:

```json
{
  "transport": "gateway-plugin",
  "endpoint": "https://your-central-dashboard.example",
  "directory": "/absolute/private/connector-state",
  "profile": "YOUR_PROFILE",
  "nativeUrl": "http://127.0.0.1:8642/p/YOUR_PROFILE",
  "nativeKeyFile": "/absolute/profile/.env"
}
```

Node >=22.19.0 is required. Pair/approve the agent using the normal WebUI
invitation flow, then run `node hermes-adapter/main.mjs start /absolute/config.json`
or install the existing `scripts/hermes-service.mjs` user service. Keep the key
file and connector state private (0600/0700). No key is sent to the browser.

## Session boundary and reduced feature surface

This opt-in transport creates **new gateway-owned WebUI conversations**. It does
not adopt existing native-runs/canonical sessions or another platform's live
conversation. Existing native-runs state must not be overwritten: use a distinct
private connector state directory, and retain the old enrollment/bindings/receipts
for rollback and access to old chats. Do not run competing connectors under the
same enrollment. Switching modes on an existing state directory fails closed.

History is native; the plugin retains only bounded presentation metadata, command
outputs and durable replay fences. Slash results are often absent from Hermes'
model transcript, so the connector exposes recent native command outputs as
presentation messages. Ordinary asynchronous results are observed through
read-only polling and published as history/busy invalidations. No token streaming,
media uploads, reactions, rename, structured approval dialogs or fabricated
run-scoped steer/stop APIs are advertised by this initial plugin transport.
Native text confirmations (`/approve`, `/cancel`) remain gateway-owned.

An accepted/pending request is **not proof of completion**. Native output may be
available before processing finishes. Both connector and plugin fence operation
UUIDs before execution. Lost ACKs/restarts never replay a command automatically;
inspect the native session and receipt before deliberately taking another action.
Plugin state uses Hermes' atomic, quota-bounded profile storage (10 MiB on the
tested build); quota exhaustion fails closed, not by deleting replay fences.
The gateway must have a single owner per profile/plugin state.

## Validate

```sh
node --test test/hermes-platform.test.mjs test/hermes-native-wait.test.mjs
HERMES_SOURCE=/path/to/hermes /path/to/hermes/python test/hermes-gateway-plugin.py
```

The real-Hermes test sets an isolated Hermes home and disables lazy dependency
installation. It exercises plugin package imports, supported registration,
authentication, `/version`, `/new` plus native `/approve`, session identity changes,
incomplete creation recovery and durable replay fences. No provider request or
live operator history is used. Use a disposable new chat for production acceptance;
check `/version` and a session-scoped command, not a destructive existing chat.

## Rollback

Stop the connector without replaying pending operations. Disable/remove the
plugin with Hermes' supported plugin CLI, remove only its platform config entry,
and restart the gateway through its service manager when idle. Restore the old
connector config/state/enrollment and start its service. Keep operation receipts
and native history; never clear replay fences to make an uncertain mutation retry.
