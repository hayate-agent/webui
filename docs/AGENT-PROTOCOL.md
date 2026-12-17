# Agent protocol: what the dashboard asks of an agent

Runtime interactions use **neutral features**; each agent translates requests
for its own harness. Onboarding alone offers an explicit agent type to generate
the correct self-setup instructions, not to infer runtime capabilities.

## Typed setup invitations

`GET /api/workspace/agent-relay` advertises `agentTypes: ['hayate','pi','hermes']`.
The existing invitation POST accepts `{name, agentType}` and returns
`{code, expiresAt, endpoint, transport, agentType, prompt}`. Missing type defaults
to Hayate for older clients; invalid types are rejected before issuance. The type
is setup metadata, never an authorization grant. Tokens/scopes and explicit
central approval stay unchanged. The prompt contains self-install/configure/pair/
start instructions; operator pastes it into the target without manual connector
configuration. No capability advertisement = legacy Hayate-only onboarding.
Non-Hayate invitations with missing/wrong type or prompt are not offered to copy.

## Transport-independent own-agent contract

A backend advertising `local-agent-protocol-v1: 1` exposes its own agent at
`/api/workspace/agents/local/{read,request}` using **the same** capability/input
contract as registered agents. `local` is a reserved server-side dispatch target,
not a second peer registration. The authenticated principal stays unchanged; the
server, never request JSON, supplies own-operator scope. A standalone hub with no
execution host must not advertise or accept this target.

The WebUI discovers this target alongside its registered agents and uses the same
sidebar, conversation renderer, paging, message actions, delivery modes, directory
picker, model picker, work/orders, menus and archive restoration. Existing
`#/chat/local/<id>` bookmarks, pin keys and hidden-item preferences remain valid.
The own workspace SSE stream invalidates this projection; the owner still serves
authoritative reads. AgentLink sharing grants are unchanged: own access to a
private project does not share it with a remote peer.

**New functionality must extend the neutral contract and common UI, not add a
new `local-*` capability or a second local implementation.** Legacy APIs without
this capability retain their compatibility UI until their backend is upgraded;
a frontend-only update cannot establish this migration. Roll out the Plugins
backend first, then the WebUI, and verify both targets. The mandatory
`test/agent-parity.browser.mjs` matrix compares own and remote menus and exercises
restore/open, history, stop, send intent, global settings, projects and bookmarks.
Plugins' `dashboard-api/test/agent-parity.test.mjs` checks real service behavior,
read-only GET enforcement, principal isolation and peer sharing boundaries.

Operator management extensions (never offered to inbound autonomous peers):

- `project-manage-v1`: `projects / {action:'update', projectId, patch}` for title,
  settings, hierarchy and recoverable lifecycle; parent must be in scope.
- `stream-settings-v1`: `streams / {action:'settings', streamId, settings}`.
- `stream-convert-v1`: `streams / {action:'convert', streamId}`; the new project
  remains in that operator connection's scope.
- `workspace-settings-v1`: `projects / {action:'settings', settings}`; `streams /
  {action:'list'}` returns operator defaults as `settings`. Object overrides stay
  empty to inherit; global defaults are never copied into object settings.
- `project-create-v1` additionally accepts an in-scope optional `parentId`,
  `directories` and `repositories`; the workspace validates every path.
- `git-catalog-v1`: `projects / {action:'catalog', operation:'providers'|
  'organizations'|'repositories', provider?, organization?, page?}`; read-only,
  host-held credentials, configured checkout mappings, never browser-held tokens.
- `project-sync-v1`: `projects / {action:'sync', projectId}` shares settings through
  that agent's own hub after checking the project belongs to the connection scope.

Cross-repository acceptance (with the matching Plugins source installed):

```sh
npm run build
HAYATE_PLUGINS_ROOT=/path/to/plugins node test/agent-parity.integration.mjs
```

This test uses real authenticated TLS, owner HTTP dispatch, outbound WSS, dynamic
shared projects, archive restoration and live replies on both transports. The
frontend proxy must forward the known `stream-delta-v1` negotiation token; dropping
it leaves a seemingly streaming-capable chat without pushed owner events.

The WebUI's canonical build label is `<package version>+<short revision>` in full
checkouts, shallow checkouts and Git-less source archives alike. Commit count is
optional diagnostic metadata in `build-info.json`, not part of the version.

## Runtime contracts

| Feature | Requests the dashboard sends | Meaning |
| --- | --- | --- |
| `working-directory-v1` | `streams` / `{action:'directories', path?}` → `{roots}` or `{directory, parent, entries}`; `streams` / `{action:'create', cwd?}` | The agent lists the folders the operator allowed and starts a chat in a chosen one. Choosing is optional: no `cwd` = the agent's own default. |
| `directory-create-v1` | `streams` / `{action:'make-directory', path, name}` → `{directory, parent}` or `{error:'exists'\|'not-allowed'\|'invalid-name'}` | The folder dialog can create the folder `name` (ONE plain segment, no slashes, no leading dot) inside the listed folder `path`; the agent checks its roots again and answers refusals as data. The new folder is opened and can be chosen. |
| `turn-control-v1` | `messages` / `{action:'send', mode:'steer'\|'followUp'}`; `messages` / `{action:'stop', streamId}` | Steer (after the next tool call), follow up (after the current turn), stop the running turn. |

Additional neutral contracts (old PI routes remain supported):

- `session-bindings-v1`: `messages / {action:'sessions', operation:'list'|'preview'|'set', sessionId?, status?}`.
  List returns `{sessions}` with native identity/name and presentation binding;
  preview returns bounded `{messages}` without attach/adoption. Set explicitly
  binds a host-authorized native session as active/closed/archived/deleted; it does
  not erase native history or cancel work. Only list/preview are reads.
- `dialog-answer-v1`: `messages / {action:'dialog-answer', streamId, id, generation, answer}`.
  The question projection carries `generation`. The agent resolves the exact
  native prompt/generation, not whichever question is newest. No arbitrary RPC.
- Existing `work-list-v1` / `work-step-v1` are harness-independent. Hermes projects
  native todos/tool events/subagents, never Pi router-progress files.

- `generation-control-v1`: augments `turn-control-v1` with captured `controlRef`
  on steer/stop; canonical Hermes uses its integer execution generation. Reads
  and turn-status deltas expose the ref. Stale or missing refs are refused rather
  than resolved to the newest turn. Pi/Hayate turn-control-v1 stays unchanged.
- `idle-submission-v1`: Pi `messages / {action:'send', streamId, id, mode:'idle', …}`
  may return `{queued:true}` before the owner can dispatch. This is not a delivery receipt.
  `messages / {action:'submission-status', streamId, id, mode:'idle'}` reports
  `queued`, `accepted`, `rejected` (definitely not dispatched), or `unknown`.
  The adapter retains receipts for its process lifetime; an absent receipt after
  restart is unknown, not permission to replay. Queue admission does not steer
  an active turn. Explicit retries of a known rejection reuse the same input ID.
- `run-control-v1`: reduced legacy-native control contract: steer and stop, no
  follow-up queue. Reads expose opaque `controlRef`; steer sends `{action:'send',
  mode:'steer', controlRef, ...}`, stop sends `{action:'stop', controlRef, ...}`.
  The agent must refuse a stale ref, never retarget the next run. Dialog generation
  may be an opaque native run ID (not a fabricated canonical integer generation).

### Command activity (optional, independent of model turns)

Any agent can send a `command.status` stream delta. Include the same latest
rows as `commands` on messages/read (last 12, oldest update first) for reload
and reconnect, and the active or last row as `command` on each streams/list
item for the sidebar. No agent-name detection or new write capability is needed.

    {"command":"pr-and-merge","runId":"job-7","seq":3,"state":"running","phase":"Review","done":2,"total":5,"started":1800000000000,"at":1800000010000,"steps":["Prepare","Review"]}

The envelope scopes a row to the authorized stream. Use a unique opaque
runId (1–200 ASCII word characters, dots, colons or hyphens), command without
slash or arguments (same alphabet, max 80), and increasing positive integer
seq per run, independent of the envelope sequence. Time fields are Unix ms.
Use short, safe plain-text phases (120 characters), optional counters and up
to eight recent phases. Never send credentials, raw tool arguments or logs.
States: accepted, running, waiting, input; terminal: completed, blocked, failed,
cancelled, unknown. Command acceptance is not evidence of workflow success.
Only use a confirmed outcome. A disconnect must not trigger resubmission.
Legacy agents can omit these fields. Model-only transports do not implicitly
gain native slash support. The bounded live cache is not an audit log.

### Per-message delivery and outcome

A send acknowledgement or a user row in `messages/read` may carry `deliveryStatus`:
`accepted`, `steer-queued`, `follow-up-queued`, `idle-queued`, `processing`,
`completed`, `incomplete`, `failed`, `cancelled`, or `unknown`. A `message.status`
delta carries `{messageId, status}` and updates only that user row. These are
connector receipts, separate from operator emoji reactions. `completed` means the
native runtime reported successful processing, or for a tracked Hayate order,
Core committed its independently assessed closure. It is not inferred from an
assistant reply, an empty queue, or a busy-to-idle transition.

A connector can supply a native row ID (`messageId`) on send, or later in a
bounded `submissionStatuses` page (`{id, status, messageId?}`, where `id` is the
WebUI submission ID). With `message-receipts-v1` the browser waits for exact
correlation instead of replacing its pending bubble based on matching text.
`submission-status-display-v1` lets the browser retain a bounded, tab-local
presentation receipt when a submission has no transcript row yet. Neither form
of status creates a native chat row or authorizes resubmission.
Hermes transports do not all return receipts for individual steers; a run ending
does not certify that an out-of-band steer was consumed. The optional Hermes
platform plugin's delivery success is not a model outcome either. Older
connectors omit unavailable statuses, and the UI retains the last confirmed state.

The initial Hermes implementation is documented in [HERMES-ADAPTER.md](HERMES-ADAPTER.md).
These contracts do not change the generic Board freshness/polling behavior.

Translation: the PI gateway maps them to PI's own routes (`/api/pi/dirs`, `/prompt` with `mode`, `/abort`). A Hayate agent's
workspace channel maps them to its Core commands (`/steer`, `/queue`, `/stop`) and its own folder roots. The chat keeps the
text the operator typed; a command the operator typed themself is never wrapped.

Older agents: gateways that announce `pi-host-v1` (or `pi-live-v1` together with `pi-chat-bindings`) keep working through PI's
own routes. `pi-live-v1` alone means nothing (older Hayate agents announced it by mistake) and never enables a control.
