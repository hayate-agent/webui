# Deploy the PI gateway on another host

## Components

The gateway is **not only a PI extension**. `pi-adapter/extension.mjs` is the thin connector loaded inside native PI. `scripts/webui-service.mjs run` starts the loopback adapter, local dashboard and optional authenticated outbound AgentLink relay. The central dashboard does not open an inbound port on the PI host. Each host needs its own enrollment; never copy another host's relay state or token.

Supported managed services: macOS launchd and Linux user systemd. The adapter uses Unix domain sockets; Windows is not supported. Linux service generation is unit tested; live Linux lifecycle acceptance must be performed on the target host. macOS launchd is the existing production path.

## Reproducible checkout installation

Install Node >=22.19.0, npm, and PI on the target host. Clone this repository to a stable location (not a temporary worktree), select a reviewed revision and run:

```sh
npm ci --ignore-scripts
npm run build
npm run pi:install-connector
```

The connector command creates a self-contained `~/.pi/agent/extensions/hayate-webui.js` bundle mode0600 from **that host's checkout**, not a developer machine. Native `.mjs` imports can remain cached across PI reloads, so the installed entry deliberately contains the connector and history pager together. It refuses to overwrite an existing connector. Keep the checkout in place while the service/extension is installed. To relocate: run `npm run service -- uninstall` from the old checkout before moving it (both generated service definitions reference the original checkout), inspect/remove the old generated shim yourself, then reinstall the connector AND run `npm run service -- install` from the new checkout and reload PI. Do not load this extension twice via both package configuration and discovery shim.

Create `~/.pi/webui.json` with private permissions (directory0700, file0600). All paths below must be replaced with target-host paths:

```json
{
  "version": 1,
  "hayateUrl": "http://127.0.0.1:18789",
  "roots": ["/absolute/workspace"],
  "sessionRoots": ["/absolute/home/.pi/agent/sessions"],
  "piExecutable": "/absolute/path/to/pi"
}
```

`hayateUrl` is the target host's reachable Hayate backend; it is not a credential URL. See LOCAL-START.md and SERVICE.md for TLS and central enrollment configuration. Consult the enrollment usage in `scripts/pi-relay-enroll.mjs` before running `npm run pi:pair`; do not pass unsupported flags. The service never generates or copies central credentials automatically.

```sh
npm run service -- check
npm run service -- install
npm run service -- status
```

After each source update/build, refresh the generated bundle with `npm run pi:install-connector -- --update`, then reload PI at a safe idle boundary. The update command accepts only a private, same-user generated bundle from this checkout; it rejects legacy/custom shims. For a legacy shim, inspect it, back it up outside the extension-discovery directory, and run the default installer. Do not leave two discoverable connector entries. A gateway restart does not replace code in an existing PI process. Verify `history-page-v1` in that native owner's features rather than treating a reload acknowledgement as successful activation.

Reload PI to discover the connector, then verify the session appears in the gateway. Existing sessions need the connector loaded before they can be controlled. Disk-only history stays read-only.

Linux: requires an active user systemd manager. To run after logout, an administrator must explicitly enable lingering for that user; the installer does not change login policy or request sudo. Use `journalctl --user -u net.hayate.pi-webui.service` for logs. If systemd is unavailable use `npm run service -- run` under an existing supervisor instead. Use absolute `piExecutable` because a user service does not inherit interactive shell initialization.

```sh
npm run service -- restart
npm run service -- stop
npm run service -- start
npm run service -- uninstall
```

Uninstall removes only the service definition, not histories, configuration, relay identity or connector. Remove the generated connector explicitly after inspection if retiring the integration. Do not delete PI session files.

## Manual context compaction

For an idle, gateway-owned RPC chat, send `/compact` (optionally followed by up to
4000 characters of summary instructions) through the normal composer. It invokes
PI's native `compact` RPC command, not a model prompt. Attachments and delivery
modes are refused. Terminal-owned chats still use their native terminal controls.

The response confirms **admission**, not success. The detached broker reserves the
session before checking native streaming/compacting/queued state, rejects concurrent
input and release, and retains maintenance through gateway reconnects without a
short HTTP deadline. Stream maintenance events report completion or failure and
refresh history. Provider refusal is not successful compaction and is never retried
automatically. The terminal attachment client uses the same composer endpoint.

Existing detached brokers retain their loaded code across gateway upgrades. For a
pre-fix broker, explicitly release the idle session, verify native exit, and resume
it once through the saved-session action; do not delete locks or open a second
writer. The original session identity and history are retained.

## Session continuity and upgrading older gateways

Browser-created RPC sessions now run in private detached brokers, independently of
HTTP/relay gateway lifetime. Restarting or stopping the gateway detaches its client;
startup reconnects the **same running PI process**, including busy reservations and
pending dialogs. It does not resume a file or replay an unanswered prompt. Explicit
idle-session release still exits PI. Terminal PI processes are never reparented.

The private bridge directory contains `rpc/<identity>.json`, `.r<identity>` sockets,
`rpc-locks/` and `rpc-diagnostics.log` (fixed reason codes, no prompt content).

Each admission carries a spawn fence: the broker durably marks it `spawned`, under
its per-key `rpc-locks/broker-<identity>` lock, before native PI can exist. A broker
that dies earlier (for example `MODULE_NOT_FOUND` because its release was removed)
provably owns no PI, so its admission is retired and the creation reports a definite
`startup-failed`; retrying the same identity starts one chat and sends no prompt.
Unfenced (older) or marked admissions keep the conservative `owner-unavailable`.

A gateway started from a native software-updates release publishes
`software-updates/leases/webui-<pid>.json` naming that release. The Hayate update
owner keeps leased releases and restarts a live gateway left on an older release.
`webui-service.mjs` compares physical paths, so launching it through the `current`
symlink works without `--preserve-symlinks-main`.
Unreachable descriptors are deliberately retained: inspect the process before any
manual recovery. A broken broker transport is not proof that PI exited. A broker
crash or host reboot is not transparent recovery; persisted history remains available
for an explicitly confirmed resume. Files and keys must not be deleted to force it.

**Migration:** old in-process browser workers cannot be transferred to a detached
broker while running. Before the first upgrade, inspect each RPC worker and wait for
idle/no queued input, then use its explicit release action. Do not restart the old
gateway while it owns a running turn. Updating the source alone does not migrate it.
Reinstall/update the generated service definition too: macOS uses
`AbandonProcessGroup=true`; Linux uses `KillMode=process` so a service-manager stop
cannot kill retained brokers. Existing service definitions are not silently replaced.
User logout/login policies and system shutdown may still end these processes.

Connector activation is separate: update the bundle from the installed checkout,
reload at an idle boundary, and verify `bounded-events-v1` in the connected owner's
features. A gateway restart alone is not activation. Native histories are unchanged;
only live display events are bounded. Oversized legacy frames are discarded through
the next newline without killing PI; lost command receipts remain outcome-unknown.

## Slash input: native dispatch, no blanket bridge filter

Slash-prefixed input is not rejected by the HTTP adapter or TUI connector merely
because it begins with `/`. Extension commands (including `/commit-and-push`),
skills and prompt templates pass through to native PI without a command allowlist.
Origin, attachment, size and explicit busy-delivery checks still apply. The existing
`/compact` and `/reload` maintenance routes retain their native control semantics.
`/reload` also works for adapter-owned RPC chats: the launched command extension
calls native `ctx.reload()` and acknowledges only after its receipt. Session ID,
history and writer PID stay unchanged for current owners. A detached broker from
before Voice can already advertise reload, but native reload would reuse its
old extension path. Explicit `/reload` upgrades that broker at an idle boundary:
verify saved history and native exit first, then resume exactly that file with
one replacement owner. Concurrent
writes/resume are fenced during this explicit reload; no prompt is replayed.
Reload caller timeouts retain native receipt tracking, so a late completion
releases the reservation rather than permanently wedging the session.
This does not implement TUI-only built-in menus in RPC mode: forwarding a string
is not proof that PI implements that built-in in its current mode.

Restart the gateway to activate HTTP validation changes for **all** its sessions;
detached native owners stay alive. Update the generated TUI connector with
`node scripts/install-connector.mjs --update`, then reload each terminal owner at
an idle boundary. Its in-memory filter cannot be changed by a gateway restart.
The RPC owner also releases a prompt reservation on native `disposition: handled`,
so a read-only extension command without an agent run does not leave admission
stuck busy. The TUI connector uses native command discovery to avoid creating a
model-turn reservation for registered extension commands, whose fire-and-forget
API has no completion receipt. Skills, templates and unknown slash input retain
normal prompt admission; actual agent work started by a command remains guarded
by native `isIdle()`. This deliberately preserves PI's command semantics, not an
exclusive command lock: PI dispatches extension commands before its streaming and
prompt-preflight guards, including asynchronously awaiting handlers. The public
`pi.sendUserMessage()` API returns void and exposes no handler-completion event;
`getCommands()` exposes metadata, not handlers. Do not invent a completion timeout
or promise awaited execution. A fresh WebUI submission can invoke another command
while the first awaits, just as a native PI command submission can. Relay submission
IDs still prevent replay of the same accepted input; consequential commands must
own their concurrency policy (the installed `/commit-and-push` and `/pr-and-merge`
implementations use `withRepositoryWorkflowLock`). A global command serializer
requires a native awaited dispatch API; it is not part of slash-filter removal.
Existing brokers acquire their fix on their next explicit reload or controlled
replacement; never kill a running turn just to load it.

## Verification and security

Run `npm test` and `npm run test:browser` before release. On each new platform verify service start/restart/logout behavior, session discovery, authenticated enrollment, send/stop, relay reconnect and single-owner history behavior. Loopback is not multi-user authentication; only the authenticated AgentLink is intended for remote access. Do not expose adapter3211 or dashboard3210 publicly, proxy arbitrary routes, or embed tokens in service definitions.
