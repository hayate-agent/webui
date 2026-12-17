# Use PI from the Hayate dashboard

The PI adapter connects native PI sessions to Hayate WebUI without replacing PI's
runtime or moving its conversation files. You can create a PI conversation, send
messages, steer or stop a running turn, inspect tool activity and continue saved
history from the dashboard. A terminal session appears once its PI connector is
loaded.

## Attach a finished document to a chat link

A local path in Markdown never grants access to the host filesystem. For PDF
exports and edited Markdown, explicitly attach a copy on the PI host. Use the
native session ID (not the disk alias), assistant message ID, exact link target
and the actual source file. For example, for `[Plan](.plans/plan.md)`:

```sh
node scripts/pi-attach-document.mjs SESSION MESSAGE .plans/plan.md /project/.plans/plan.md
node scripts/pi-attach-document.mjs SESSION MESSAGE file:///exports/guide.pdf /exports/guide.pdf
```

Use simple inline links without whitespace or parentheses in the target.
Reopen the chat to see the attachments. Only import files intended for readers
of that session. Files are limited to 5 MiB each. The command prints the ID of
the private copy under `<bridgeDir>/chat-documents/<SESSION>/`; reimport to
replace it or remove that copy to revoke future reads. The original conversation
and source file are unchanged. No source path is accepted over AgentLink.

## Choose how to connect

| Connection | Intended use | Access boundary | Live updates |
| --- | --- | --- | --- |
| Local dashboard and adapter | Work on the same host as PI | Same operating-system user; loopback HTTP and a private Unix socket | Server-sent events in the Local PI panel |
| Central dashboard through AgentLink | Access an enrolled PI host remotely | HTTPS/WSS, central login, owner-scoped enrollment, explicit approval and revocation | WebSocket deltas in the workspace conversation when the backend advertises `browser-stream-v1`; bounded reads for older peers |

Remote access does **not** require exposing the PI adapter's HTTP port. The host
opens an outbound AgentLink connection. See [central pairing](CENTRAL-PI.md) and
[installation on another host](PORTABLE-GATEWAY.md).

The direct `PI_WEBUI_ADAPTER_URL` proxy is deliberately restricted to a loopback
dashboard and an adapter at `127.0.0.1`. It does not forward Hayate login cookies
to PI. This local-proxy restriction is not a restriction on authenticated
AgentLink access through the central dashboard.

## Start locally

Requires Node >=22.19 and an installed PI executable. From the WebUI checkout:

```sh
npm ci --ignore-scripts
npm run build
HAYATE_AGENT_URL=https://agent.example.org \
PI_WEBUI_ROOTS="$HOME/Work/Development" \
npm run start:local
```

Replace the backend URL with your Hayate API. The launcher prints the dashboard
URL, local PI endpoint and connector directory. It does not install a global PI
extension or take over already running terminal processes. See
[local setup](LOCAL-START.md) for session discovery and terminal attachment, or
[managed services](SERVICE.md) for persistent host startup.

## Sessions and history

- The connector registers an existing native TUI owner. Dashboard actions go to
  that owner rather than starting another PI process for the same live session.
- Browser-created sessions use PI's native RPC process and native persistence.
  The console client can attach to that owner; it is a text client, not the full
  native TUI.
- Saved sessions are discovered from explicitly configured session roots. Reads
  are bounded and do not migrate or rewrite PI history. History pages, outlines
  and image access are available through the adapter's bounded APIs.
- Continuing saved history is an explicit action with ownership/conflict checks;
  it is not an automatic side effect of opening a conversation. Do not separately
  open the same session in an unconnected PI process.
- **Release RPC to native console** waits for an idle RPC process to exit before
  returning native `--session` arguments. A shutdown timeout retains ownership
  and reports failure instead of claiming the session was released.

## Interaction and remaining limits

RPC input, confirmation, selection and editor questions can be answered in the
browser or console. Questions belonging to a native TUI must still be answered
in that terminal. Native custom terminal components are not rendered as browser
components, and the full native TUI cannot attach as a live client to an RPC
owner.

The adapter rejects duplicate registered owners and coordinates its own resume
requests. It cannot impose a system-wide writer lock on unrelated, unmodified
PI processes. Workspace roots constrain new RPC sessions; they are not a sandbox
for a terminal process that the same OS user has already started elsewhere.

Live transport depends on the selected interface and peer capabilities. The
workspace uses pushed deltas with sequence/epoch recovery when supported; its
HTTP fallback checks revisions every 10 seconds by default. The separate Local
PI panel uses SSE. A compatibility polling mode in the older PI panel still
uses a 1.5-second interval while the page is visible; that is not the transport
of every dashboard conversation.

An accepted prompt is not a durable Hayate queue or an exactly-once execution
guarantee. Productive requests are not silently resent after an uncertain
connection failure. Check the owning session before submitting again.

## Validate an installation

Run `npm run build`, `npm test` and `npm run test:browser`. Native acceptance tests
are opt-in and require a compatible local PI installation:

```sh
PI_WEBUI_NATIVE_TEST=1 node --test test/pi-native.test.mjs
PI_WEBUI_NATIVE_TEST=1 PI_WEBUI_BROWSER_NATIVE_TEST=1 \
node --test test/pi-tui-native.test.mjs
```

These tests use isolated session storage and a local fixture model provider.
They do not enroll a production host or grant remote access. After installation,
verify connector registration, an explicit send/stop, history continuation,
revocation and reconnect on the actual target host.
