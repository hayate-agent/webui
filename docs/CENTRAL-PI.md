# PI live control in the existing central dashboard

The local daemon is the execution bridge. The central dashboard remains the primary UI. No remote listener is enabled on the local PI service.

## Transport

The adapter opens an outbound WSS channel using the existing Hayate AgentLink protocol. Central login, owner-scoped AgentHub records, single-use enrollment invitations and explicit central approval remain authoritative. No central backend API changes are required: PI hosts advertise `pi-live-v1` via the scoped projects query and transport explicitly allowlisted PI calls through the messages capability. An ordinary Hayate peer is not treated as PI.

The central dashboard bundle must include this checkout's `dashboard/public/app.js` and `pi-client.js` (via the normal build). Existing deployed images do not acquire these changes just because the local service is upgraded.

## Pair this host

1. In the existing central dashboard Agents management, create an outbound invitation named for this PI host.
2. Add to `~/.pi/webui.json`:

```json
"relay": {
  "endpoint": "https://hayate.example.com",
  "stateFile": "/Users/example/.pi/webui-relay.json"
}
```

3. Run `npm run pi:pair` once and supply the invitation interactively. Enrollment is explicit, not an autostart/manual-server requirement. The private enrollment file is created exclusively with mode 0600; it is not a repository file. A lost local enrollment after central acceptance needs central revocation/reconciliation, not blind re-enrollment.
4. Approve the pending host in the central dashboard.
5. Restart the local user service once (`npm run service -- restart`). Subsequent login starts reconnect automatically. Revocation/authorization failure stops reconnect attempts. Productive work is never automatically retried.

The central workspace lists the enrolled PI host and supports create/send/steer/follow-up/stop, explicit saved-session continuation and RPC question answers through the authenticated API. With a backend advertising `browser-stream-v1`, the dashboard loads a bounded history page and receives `stream-delta-v1` events over its workspace WebSocket. The PI host advertises streaming on its outbound AgentLink connection. Sequence/epoch checks repair gaps without repeatedly fetching the whole transcript; disconnected or older peers use bounded reads. The workspace revision fallback checks every 10 seconds by default.

This is distinct from the optional Local PI panel (SSE) and its older compatibility polling mode (1.5 seconds while visible). Do not use that compatibility interval to describe the normal central workspace. History pages, outlines and image access are bounded; the relay does not send an entire arbitrarily large session in one response.

## New-chat startup and model defaults

Hosts advertising `async-chat-create-v1` accept `streams/create` with `async: true`
and the existing stable `idempotencyKey`. A short response reports `starting`
(with `retryAfterMs`), `failed` (fixed `code`), `unavailable` (owner reconciliation),
or the ready chat. Poll the **same creation payload and key**; only send the first
message after readiness. A transport timeout is never proof that no owner exists.
Definite capacity/startup failures can be retried explicitly with that same key;
ambiguous owners remain reserved. Older frontends/hosts retain synchronous behavior.

The same capability supports asynchronous `streams/new-chat-models`. Preview
requests share one temporary runtime per configuration and a successful bounded
cache (32 workspaces, at most five minutes). Settings, catalog and credential file
metadata changes invalidate it without reading credential contents. Preview
capacity is independent of persistent chats, and an unverified shutdown retains
its reservation until native exit is verified. Extension-only edits may take up
to the five-minute expiry to refresh the displayed defaults. An explicit
model and effort choice belongs to the new-chat draft, not its working directory.
Changing folders keeps that choice and the already-loaded model picker without
requesting another preview. Without an explicit choice, the preview still uses
the destination folder's native defaults. The real chat must confirm an explicit
choice before the WebUI sends the first message.

Both the connector **and the served frontend bundle** must be updated for the
asynchronous protocol. Updating local source does not update the central image.
The local gateway reconnects surviving detached brokers after a gateway restart.
If a Pi owner cannot answer, the dashboard can still read validated on-disk
history, including older pages. It cannot infer an idle owner from saved data.
After a machine reboot, RPC receipts carrying a different kernel boot ID no
longer reserve the writer. Already selected chats remain available as saved
history and can be continued explicitly. An unreachable broker from this boot
(or a legacy receipt without a boot ID) keeps its write reservation and can
reattach if it returns. None of these recovery paths replays prompts.

## Native terminals

Install the connector with `npm run pi:install-connector`. The generated `~/.pi/agent/extensions/hayate-webui.js` bundle reads `~/.pi/webui.json` and defaults to `~/.pi/webui-runtime`. New TUI processes register automatically. Already running processes require `/reload`; a separate process cannot silently inject code into them. After source updates, refresh the bundle with `npm run pi:install-connector -- --update` and reload at a safe idle boundary. The managed service still references its installation checkout; keep that location available.

Saved history remains read-only until you explicitly choose to continue it. Resume checks the adapter's ownership and reports conflicts; it cannot detect every unrelated PI writer. Never start a second writer merely to remove the read-only label. Native TUI-only questions remain terminal-owned; RPC questions are remotely answerable.

## Verification

`npm run build && npm test`

`PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/playwright" npm run test:central-browser`

Central-browser test disables the local `/api/pi` proxy entirely and drives create/send/live-text/stop/dialog actions via central AgentHub-shaped requests. Separate relay tests validate route scope, cookie isolation and duplicate rejection. These fixture tests do not claim a production enrollment or central deployment has occurred.
