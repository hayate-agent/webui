# Native Hermes connector (initial implementation)

Hermes is a normal enrolled agent in the central workspace, not a local PI panel,
embedded Hermes website or OpenAI model provider. A host-side connector attaches
to the shared **canonical Hermes gateway** and opens outbound AgentLink WSS.
The gateway remains the execution/history owner. No public Hermes HTTP port is
created and opening a browser does not start a second agent runtime.

## Scope and compatibility

This initial slice implements:

- existing single-use enrollment and central approval/revocation flow;
- explicit session sharing and a neutral session picker (old PI picker preserved);
- native create/attach, bounded transcript pages, text send, follow-up, steer, stop;
- generation-bound ordinary approval and clarification answers;
- bounded stream deltas with gap repair via a replacement native snapshot;
- **the existing right-hand Agent Board**, with a main card even without todos,
  native todos, observed tool execution/output and native subagent roster/events.

**Dashboard tools:** the connector offers the MCP servers of the Hermes profile (`mcp_servers` in `config.yaml`) to dashboards, like PI
and Hayate agents do (`docs/DASHBOARD-TOOLS.md`). It talks to those servers directly; Hermes has no route to run one of its own MCP tools.
`tools.include`/`tools.exclude` are honoured, `${NAME}` is resolved from the environment or the profile's `.env`, and an `auth: oauth`
server is used only with a token Hermes stored and that has not expired (never refreshed here).

No PI feature flags or PI control routes are advertised by Hermes. Provider,
memory, skills and credentials remain configured on the Hermes host. Explicit
Steer against an idle/ended execution is refused; it never becomes a new prompt.
The UI sends an ordinary initial prompt when the displayed session is idle.

**The general Board freshness/stall-warning redesign is deliberately excluded:**
the operator is handling it separately. This connector supplies native records
and truthful known/unknown runtime labels to the current Board. A completed turn
does not mark an unfinished todo plan complete. A missing child is not reported
as successfully finished.

Reference: Hermes v0.23.6 canonical contracts (release target
`a6d60eda2aa6d0bf59189a79647ca8e35600a141`). Compatibility is probed with
`runtime.describe`; requires `tui` creation policy and `session-transcript-v1`.
This is not a claim that every older/newer release is supported. The shared
`@hermes/shared` package is private in Hermes' source workspace and is not an npm
dependency here.

## Existing Homelab native-runs mode

The existing Mac Mini gateways do not support canonical `gateway attach`. Use the
explicit **`native-runs` mode**, not a TUI sidecar or OpenAI chat-only provider.
This mode speaks the running gateway's `/api/sessions`, `/v1/runs`, run SSE,
exact-run steer/stop and exact-request approval APIs. No new Hermes runtime starts.

Example host-local configuration for kalliope (do not copy credentials here):

```json
{
  "transport": "native-runs",
  "endpoint": "https://hayate.example.org",
  "directory": "/Users/karsten/.hermes/hayate-webui-kalliope",
  "nativeUrl": "http://192.168.1.50:8642/p/kalliope-7-3",
  "nativeKeyFile": "/Users/karsten/.hermes/profiles/kalliope-7-3/.env",
  "allowInsecureNativeHost": true
}
```

Run the connector **on the matching Mac Mini**. The credential file must be private
and user-owned; only its literal `API_SERVER_KEY` is read. It is never sent to the
browser, controller or relay. There is no proxy/redirect following. The explicit
HTTP exception above is needed because this gateway binds its own LAN address,
not loopback; do not use that opt-in to move plaintext keys across machines.
Prefer loopback or HTTPS where the actual host listener permits it.

Pair/start commands below apply to either explicitly selected mode. Native-runs
mode does not accept `roots`, custom executables or gateway-start flags: legacy
session creation has no verified cwd contract. The profile's configured tools,
providers, history, skills and memory remain native. No model override is sent.

### Emoji reactions (both transports)

The connector advertises `reactions-v1` for writable WebUI chats. Operator
reactions are private connector annotations in `reactions.json`, keyed by session
and stable native message row ID, retained across reconnects/restarts. They are
**not written into Hermes' database** and do not appear in native Hermes clients.
This preserves the WebUI's multiple-emoji semantics rather than using canonical
Hermes' incompatible one-reaction-per-author toggle; the installed native-runs
API has no reaction endpoint. Back up this file alongside bindings and operation
receipts. Shared imported history remains read-only.

Adding/removing the same emoji is idempotent. Acknowledgments (including 👍, ❤️,
🙏, ✅) and removals never wake Hermes. Other new reactions submit an ordinary
native reply quoting the exact message, using the existing durable submission
fences. Busy/uncertain sessions refuse an expressive reaction before storing it;
no implicit steer, interrupt, automatic follow-up or replay occurs. A lost wake
ACK retains the annotation and a durable pending-wake fence; the UI warns that
delivery is unconfirmed. It never silently resends, including after remove/re-add
or restart. Resolve such uncertainty deliberately; do not delete the fence merely
to retry. Annotation storage is bounded and fails closed instead of pruning.
Messages are resolved within their authorized native session, scanning at most
50 history pages; unavailable/older targets are refused, never retargeted.

### Slash-command compatibility on the installed hosts

Canonical mode executes explicit slash input through native `slash.exec` and,
only for an explicit not-owned refusal, `command.dispatch`. It does not impose a
WebUI command allowlist or silently convert a command into steer/model input.

**Native-runs is not slash-command capable on the currently installed hosts.**
Read-only checks on 2026-12-06 confirmed this on both `karsten@192.168.1.50`
(kalliope-7-3) and `karsten@192.168.1.53` (kaenguru): authenticated
`GET /v1/capabilities` advertises session/run APIs but no slash/command endpoint,
and `hermes gateway attach --json` exits 2 because `attach` is not a command.
No host upgrade, gateway restart, TUI sidecar or productive command was attempted.
Sending `/reload` in `/v1/runs` input is ordinary model input, not a native reload,
and must not be used as evidence that this requirement is complete.

Completion requires a profile/session-scoped command API in the native gateway,
including native command results and mutation acknowledgement, followed by its
connector integration and a disposable live-session acceptance check. A generic
CLI child is not an equivalent substitute: environment/model/history changes
must affect the owning runtime, and uncertain mutations must not be replayed.
Until that native capability is supplied, the operator's all-Hermes slash-command
requirement remains open. Do not start the excluded legacy TUI sidecar or upgrade
the installed Hermes hosts merely to hide this compatibility gap.

### Supported platform plugin alternative (opt-in)

The separate [`hayate-webui-gateway` platform plugin](../hermes-adapter/gateway-plugin/README.md)
and explicit `gateway-plugin` connector transport use Hermes' existing authenticated
platform event callbacks. They do not modify Hermes sources, start a TUI sidecar,
or send slash text through `/v1/runs`. Both ordinary messages and commands enter
the native gateway's platform lifecycle, including native permission/confirmation
handling. Delayed output/completion is observed read-only and published to clients.

This mode creates new gateway-owned WebUI chats; it does **not** retrofit or adopt
existing native-runs sessions. Use separate connector state and retain old chats
and replay receipts. The plugin README documents public installation, exact API
requirements, security boundaries, reduced features, testing and rollback.
Local real-GatewayRunner tests do not establish deployment/live acceptance on the
two hosts; the native-runs limitation above remains true for that transport.

### Native-runs safety and reduced capability surface

- Only sessions created by this connector are writable. Optional explicit
  `sharedSessions` are preview/read-only; this prevents adoption of an existing
  live chat as a competing writer. Native IDs and completed receipts persist.
- `rename-streams` updates connector-created sessions through native
  `PATCH /api/sessions/{id}` with only the title field. Both the sidebar chat menu
  and session picker use the same authorized mutation; no prompt, new run or stop
  is issued. Shared imported history stays read-only. Confirmed native titles are
  reflected in list/read/Board metadata and retained across connector restarts.
- Regular prompt admission carries a stable `Idempotency-Key`. Before submission,
  an uncertainty fence is durably written. Lost responses are **not retried**, even
  after restart or the native 24-hour deduplication retention expires. The session
  stays read-only for deliberate operator reconciliation. Unknown/abandoned native
  runs likewise prevent starting another turn. No automatic task resumption.
- `run-control-v1` advertises steer/stop, **not** canonical follow-up queue support.
  The UI hides Follow up. Steer/stop carry the captured `controlRef` (exact native
  run ID); stale controls are refused rather than retargeting the next turn. Steer
  is never converted to an ordinary new prompt after execution finishes.
- Approval uses the exact native run ID plus request ID, with choices restricted
  to those currently offered. Legacy run identity is carried as an opaque dialog
  generation; no integer canonical execution generation is fabricated. Clarify,
  sudo/secret entry, native follow-up queue, directories and media stay unavailable.
- SSE is an observation stream independent of execution ownership. Connector exit
  detaches transport; it does not stop accepted native work. Restart reads status
  and replays the retained run event stream from sequence zero without replaying a
  prompt. Gaps/disconnections mark observation unknown; no missing work is invented.
  Automatic repeated polling/reconnect of a failed stream is deliberately absent.
- Native result previews are labeled partial. Concurrent same-name tool events
  without stable call IDs are not arbitrarily paired. Only genuine native todos
  are projected, and unfinished todos remain open after run completion.

## Configure a canonical-gateway host

Requires Node >=22.19 and a separately installed/configured Hermes executable.
Use a private state directory owned by the account running Hermes. Example
`~/.hermes/hayate-webui.json` (paths must be absolute):

```json
{
  "endpoint": "https://hayate.example.org",
  "directory": "/Users/example/.hermes/hayate-webui",
  "roots": ["/Users/example/Work"],
  "sharedSessions": ["EXPLICIT_NATIVE_SESSION_ID"],
  "startGateway": false
}
```

Optional `profile` selects one Hermes profile; optional `executable` selects the
installed command. No shell is used to execute it. Unknown settings are refused.
`startGateway: false` only attaches; start Hermes yourself. Explicitly setting it
to true allows the standard `hermes gateway attach --start --json` bootstrap. It
does not create a replacement session runtime or restart a stalled turn.

`sharedSessions` is an explicit host allowlist of existing native session IDs.
Only those and chats previously selected/created by this connector are exported.
No automatic whole-profile history exposure. Preview is a read, not adoption;
selecting a historical session explicitly permits native attach/adoption on open.
The local gateway still enforces its own authorization/adoption rules.

Roots restrict folder browsing and new-session cwd and reject resolved symlink
escapes. They are **not a tool sandbox** and do not limit tools in an already
shared native session. One connector is allowed per private state directory;
use one per profile/central registration. Do not copy enrollment files between
hosts/profiles or start several connectors sharing the directory.

## Add Hermes through Agents (normal onboarding)

In the existing central WebUI choose **Agents → Invite outbound agent**, select
**Agent type: Hermes**, enter the agent name, and copy the generated prompt into
that Hermes agent. The prompt already includes the actual central URL, single-use
invitation, native profile/gateway discovery, local connector configuration,
pairing and per-user service setup. **The operator does not preconfigure a
connector or assemble JSON.** The target agent performs those steps on its own
host. Finish by approving its incoming connection in the same Agents screen.
The type chooses setup instructions, not authority or runtime capabilities.
If the profile's native API is disabled, the prompt has the agent enable it on
loopback with a locally generated `API_SERVER_KEY` and gracefully restart its own
gateway as its last step. The connector waits (bounded, read-only capability probe)
until the API is reachable; an HTTP refusal such as a wrong key fails immediately.
Hayate retains its plugin setup prompt; Pi gets its own connector setup prompt.
The central backend must include typed invitation support. Older backends expose
Hayate only with an explicit update hint, never a misleading Hermes invitation.

The agent must not move native API credentials off-host or expose the invitation
in argv, files, shell history or logs. `--code-stdin` accepts bounded secret input
for execution tools with stdin or process input. On Hermes, the prompt names
`terminal(pty=true, background=true)` and `process(action="submit")`: wait for
"Ready for invitation input" before sending; terminal echo is disabled. The
invitation already exists in native conversation/tool history; do not export
that history or claim tool inputs are absent from it. A tool without any process
input channel must report that limitation, not save a secret file instead. No automatic enrollment retry after an
uncertain result. Central approval remains exclusively with the operator.

## Pair and run (manual reference / troubleshooting)

These commands document what the setup prompt tells the target agent to do;
manual operator preconfiguration is not the normal onboarding path.
From this checkout:

```sh
npm ci --ignore-scripts
npm run build
npm run hermes:pair -- /absolute/path/to/hayate-webui.json
npm run hermes:start -- /absolute/path/to/hayate-webui.json
```

Create an outbound invitation in the existing central Agents management, paste
it interactively into `hermes:pair`, then approve the pending host centrally.
Enrollment credentials are written privately to `directory/enrollment.json`.
They never enter browser storage. Pairing reuses the established AgentLink
enrollment helper, including refusing to overwrite an existing registration.
Reconcile/revoke centrally instead of deleting a file and enrolling blindly.

The native attach output contains a 30-second single-use ticket. The connector
uses it only for the loopback `hermes-gateway-v1` WebSocket, with no Origin header,
no URL credential and no redirect following. Every reconnect obtains a new ticket.
Do not record attach stdout, enrollment files or WebSocket subprotocols in logs.

SIGINT/SIGTERM closes the connector and its viewers, not accepted Hermes work.
Central revocation stops relay reconnection; it does not delete history or cancel
native execution. After a hard connector kill, inspect whether the process still
runs before manually removing its `connector.lock`; automatic takeover is refused.
Pair/start alone installs no launchd/systemd service. For managed lifecycle use
`npm run hermes:service -- install /absolute/config.json` after enrollment. This
creates an exclusive per-user launchd/systemd definition keyed by private state
directory; multiple profiles do not overwrite each other. Actions: `status`,
`start`, `stop`, `uninstall`. No automatic restart after failure/revocation is
configured; inspect enrollment/native state and stale locks before explicit
restart. Login start connects transport only and never resubmits native work.
Installing this service does not restart Hermes. Keep the checkout available.

## Recovery, board and remaining limits

- Create IDs and normal prompt IDs are retained in a private operation journal.
  Completed receipts survive connector restart. Accepted means admitted, not done.
  Initial limitation: receipts are not compacted or expired; the journal retains
  full intent text in private files. Monitor disk/inode usage. Do not delete old
  receipts to reclaim space without a replay-safe retirement policy: removing a
  control receipt can remove its uncertainty fence. Bounded retention/compaction
  remains a follow-up before long-running rollout. As a conservative operator
  warning threshold, check daily and before upgrades: `du -sk <directory>/operations`
  and `find <directory>/operations -type f | wc -l`; warn at 100 MiB or 10,000 files,
  or less than 1 GiB free on the state volume. Stop accepting new work and reconcile
  storage policy before capacity is exhausted. Stop only the connector if needed;
  accepted Hermes work remains native. Do not remove pending or completed receipts
  to make the warning disappear. These are operational thresholds, not automatic
  pruning or proof that a smaller journal cannot exhaust a constrained volume.
- An uncertain steer, stop or answer is never automatically re-executed. Inspect
  the native session; do not generate a fresh command merely to bypass uncertainty.
- Native gateway loss clears the local attach cache. Reconnect restores selected
  session snapshots; epoch/sequence gaps reset the bounded browser view. Native
  history remains authoritative. Local tool-output cache is disposable; a missing
  output is explicitly described as no longer retained.
- A native `unknown` admission is shown as lost/unknown, not success. **Resolve it
  explicitly in native Hermes in this initial slice**, e.g. its supported discard
  workflow. There is no WebUI Resolve-unknown button yet and no automatic replay.
- Board subagents show goals/models/states and last observed runtime/tool label.
  Dedicated per-child transcript/output expansion and child steering/stop are not
  implemented yet. Only observed tool steps have the existing Show output affordance.
- Managed-worker configurations may not expose process-local subagent projections;
  the main runtime label explicitly marks unavailable subagent projection.
- Canonical mode does not advertise rename until its revision-fenced metadata
  mutation contract is integrated; native-runs mode supports it as described above.
- Canonical mode executes operator slash input through native `slash.exec`, with
  `command.dispatch` fallback only for its explicit not-owned refusal. Native
  send/skill directives become normal admissions; exec output/prefill is returned
  to the composer. Commands are never demoted to steer/model text by WebUI mode
  heuristics, and uncertain command ACKs are not replayed. Native authorization
  still applies. Native-runs currently has no slash-dispatch API: unchanged
  `/v1/runs` input alone is NOT evidence that a command executed natively.
- No media upload, branch, remote secret/sudo entry, arbitrary raw RPC
  forwarding, model-management UI or OpenUI tool bridge in this
  slice. Unavailable capabilities are not advertised. Clarify supports text (and
  skip/cancel as empty answer); richer multi-select rendering remains native.
- Opening the first bounded page reads at most 40 native transcript rows and keeps
  relay JSON bounded. Event caches, tools and child cards are capped. History
  compaction and cache reset can change which old details are retained.

## Backend companion change

The existing central Plugins read classifier needs the companion commit from
`pi/code-workflow/mx61845m-hermes-neutral-read-contract`:
`dashboard-api/workspace-http.mjs` accepts neutral `messages/sessions` list/preview
and the existing read-only directories/changes/work/work-step actions. Selection,
answers, stop and send remain mutations. There is no arbitrary RPC pass-through.
Deploying WebUI alone against a backend refusing these reads is not sufficient.
This source change is isolated from concurrent Plugins changes and is **not deployed**.

## Verification

```sh
npm run build
npm test
npm run test:hermes
# Optional cross-repository gate against the companion Plugins checkout:
HAYATE_WORKSPACE_HTTP_SOURCE=/absolute/plugins/dashboard-api/workspace-http.mjs \
  node --test test/agent-read-contract.test.mjs
```

Hermes tests exercise a real local WebSocket server for ticket/protocol/reconnect,
service mappings with native-shaped fixtures, the actual outbound relay frame
handler, persistent receipts and a real Chromium dashboard fixture showing main,
todos, two subagents and an approval response. They are **not a native Hermes
installation/inference/production certification**. Before rollout, run a disposable
real Hermes profile through enrollment, create, native/browser simultaneous attach,
two actual delegations, approval/clarify, stop, lost ACK and gateway-kill recovery.
No native Hermes executable was installed or updated by this implementation.
**Operator correction: the workstation Hermes is a leftover, not an acceptance
host. Do not use it. Authorized targets are Känguru and kalliope-7.3 on dedicated
Homelab Mac Minis.** Their lack of the new canonical attach contract is a real
compatibility gap in this initial connector, not permission to upgrade a host.

### Actual Homelab evidence (2026-12-02)

- Känguru: `karsten@192.168.1.53` (`mac-mini-knowledge`), profile `kaenguru`.
  Live launchd gateway identifies v0.22.2, code
  `4492a69cb32292eab72b8f6418b6f9f9eb40134f`.
- kalliope-7.3: `karsten@192.168.1.50` (`mac-mini-agents.home`), profile
  `kalliope-7-3`. Live launchd gateway identifies v0.21.6, code
  `d4d2ab7b5d104166e7e22a02cafd12f1fe456a31`.
- Both expose profile-scoped native sessions and `/v1/runs` on their running
  gateway, including durable 24-hour admission IDs, run SSE, stop/steer/approval.
  Neither has CLI `gateway attach`. Do not start the old TUI sidecar as a substitute.
- `scripts/hermes-native-probe.py` runs on the chosen host via SSH stdin, reads its
  profile API credential only there and creates a new isolated test session. It
  never resumes existing chats or prints credentials/history. Running it again
  creates new work, so it is a manual acceptance action, not an automatic test.
- A single Känguru run was admitted/deduplicated, then failed before tools/history
  with `RecursionError: maximum recursion depth exceeded`. Traceback alternates
  `agent/thread_scoped_output.py:87` and `agent/process_bootstrap.py:168`.
  This is a remote Hermes runtime failure, not a WebUI result. No restart/replay.
- A single kalliope run was admitted/deduplicated and completed with five observed
  tool executions (including todo/terminal/delegate), two real child starts and
  two completed children. The final native todo list still leaves its second
  item in progress: turn/child completion must not fabricate plan completion.
- Sanitized selected actual events are retained in
  `test/fixtures/hermes-kalliope-native-run.json`. `run-events.mjs` translates this
  native run observation contract into the existing Board projection. Legacy
  previews are labeled partial, ambiguous same-name tool completions are not
  guessed, and missing canonical execution generations are never invented.
- The actual event replay passes unit tests and Chromium Board rendering (main,
  native todo, five tools, two children). **This is observation replay, not live
  AgentLink/WebUI E2E or a complete legacy session/control implementation.**

### Follow-up live connector verification

Native-runs mode is now wired into `hermes:start` through `runs-http.mjs` and
`runs-service.mjs`. A manual `scripts/hermes-live-acceptance.mjs` test builds a
short-lived host process, transfers it to a private temporary directory on
kalliope, and forwards a temporary TLS AgentLink receiver over SSH. Real Chromium
uses a local central-backend fixture, the real AgentLink protocol/relay handler,
the connector on the Mac Mini and the actual running Hermes native gateway.
**This is not production enrollment, the real central AgentHub authorization
path, or a full production rollout certification.** The script creates new work;
it is not part of `npm test` and must not run automatically or be retried after
uncertain delivery. Never set `NODE_TLS_REJECT_UNAUTHORIZED=0` for this test.

Verified live:

- Browser prompt -> real TLS AgentLink -> native admission/stream -> existing
  Board with main, two actual todos, tools and two real child agents.
- Late steer refused after run completion, without creating another turn.
- Separate controlled foreground sleep run accepted exact-run steer and settled
  after exact-run stop. No service restart/update or production registration.
- Current receipt: session `hayate_9c0c58af09294994b6ada263bfb39a1f`, run
  `run_a8e06cf4f18f40afbcd4445bf846f474`; controls session
  `hayate_a90a596b9f5344c9ae626fd72c1e0578`, run
  `run_27809838033a4b368039eda66ffde074`. Host-side acceptance state retained under
  `/tmp/hayate-webui-acceptance.bBQSjq/state`. Temporary connector stopped cleanly.
- Final live connector restart verification: session
  `hayate_9f83d155ccb34302917b34a27ff72392`, run
  `run_45bfacf8f02345e7a7ead533dc4be63f`; controls session
  `hayate_0cee7c898dd54d6790ea08f681f1145f`, run
  `run_bad35b6c0cc94b449c3efa6255b9f2a6`. Temporary connector was stopped and
  restarted against `/tmp/hayate-webui-acceptance.fygNxI/state`; the same run and
  both children were restored from native status/SSE without submitting a prompt.
- Real central source acceptance (isolated temporary state, not production):
  `scripts/hermes-live-hub-acceptance.mjs` uses the actual Plugins `AgentHub`,
  `AgentRelay` and `LocalVault`. Verified enrollment, pending-before-approval,
  explicit approval, owner isolation, actual native answer, same-run duplicate
  receipt and revocation. Session `hayate_84397d4ada944d889fa77697ec6838fc`,
  run `run_d4c473f768414661a8d4b5230eed39e2`, retained host state
  `/tmp/hayate-hub-acceptance.821R8B/state`. Temporary registration revoked and
  test connector stopped. Set `HAYATE_PLUGINS_SOURCE` to the companion Plugins
  checkout to run manually; generated `agent-link/vendor/websocket.mjs` must be
  present using the project's standard vendored WebSocket artifact.
- Combined normal integration acceptance now uses the same script with real
  `WorkspaceHTTP` and `Workspace`, real `AgentHub`/`AgentRelay`, actual Chromium
  session-picker/send/Board interactions and the remote kalliope native gateway
  in one path. Passed session `hayate_dc1938b38816439c95ca51a19512ae06`, run
  `run_cfb4a727d4de4bbb938c56b71947f2dd`: two native todos and two actual children
  rendered, native answer received, duplicate send returned same admission,
  owner isolation and revocation passed. Host evidence:
  `/tmp/hayate-hub-acceptance.uskHWf/state`. This uses actual central implementation
  in temporary state, not shaped workspace HTTP responses; ordinary login/state/
  preferences bootstrap remain the presentation test shell. Test registration was
  revoked and temporary connector stopped; no persistent deployment implied.
  This closes the earlier split between central-source and browser live tests.
- Earlier successful live browser receipt: session
  `hayate_0a687b38e60e4cbd907f9fa0aa2beca6`, run
  `run_47c1df8e9bf44f22be4aa020868c9533`, state under
  `/tmp/hayate-webui-acceptance.sicy7T/state`.

Operator scope correction: **Känguru and kalliope-7.3 are explicitly designated
working/test targets for this integration.** Continue ordinary integration on
those hosts. Gateway-crash injection was an assistant-added test idea, not a
product requirement, acceptance prerequisite or reason to block delivery. No
maintenance window or disposable gateway is required merely to finish this task.
The deployed central environment and real approval UI still need to be described
according to actual evidence, not conflated with optional crash exercises.

`test/hermes-runs-faults.test.mjs` now tests the executable safe subset through
actual local TCP/HTTP with the observed native contract:

- admission accepted then connection killed before its response: persistent fence
  survives connector restart and blocks both original and newly minted prompt IDs;
- concurrent same-UUID submissions return one receipt; distinct same-session
  submissions serialize and only one native run is admitted;
- SSE socket death marks lost observation/unknown, does not mark the native run
  finished, submit again, or create a reconnect loop;
- stale run and disallowed approval choices produce no native approval call;
  consumed exact request with lost ACK cannot consume the next prompt, including
  attempted reuse of the operation ID with changed request identity.

These are **real transport fault tests with a simulated native server**, not a
claim that the Homelab gateway was crashed or competing native clients were
exercised. Live connector restart restoration and actual central source
enrollment/revocation passed in isolated temporary state. No production registration was attempted. Känguru still has the separately observed recursion failure. No
service upgrade/restart, existing-session adoption or production configuration
changes were performed. Canonical and native-runs modes retain separate contracts.

Dependency audit of the unchanged lockfile reported two critical entries in the
existing `@earendil-works/pi-mcp` → `cross-spawn` chain (Windows batch command
injection, GHSA-ghv9-86vm-4v8m). This slice adds no dependency/lockfile changes and
performs no blanket `npm audit fix`; dependency remediation is separate rollout
work, not evidence that the audited issue is harmless on all target hosts.
