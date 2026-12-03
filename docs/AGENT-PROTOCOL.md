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
- `run-control-v1`: reduced legacy-native control contract: steer and stop, no
  follow-up queue. Reads expose opaque `controlRef`; steer sends `{action:'send',
  mode:'steer', controlRef, ...}`, stop sends `{action:'stop', controlRef, ...}`.
  The agent must refuse a stale ref, never retarget the next run. Dialog generation
  may be an opaque native run ID (not a fabricated canonical integer generation).

The initial Hermes implementation is documented in [HERMES-ADAPTER.md](HERMES-ADAPTER.md).
These contracts do not change the generic Board freshness/polling behavior.

Translation: the PI gateway maps them to PI's own routes (`/api/pi/dirs`, `/prompt` with `mode`, `/abort`). A Hayate agent's
workspace channel maps them to its Core commands (`/steer`, `/queue`, `/stop`) and its own folder roots. The chat keeps the
text the operator typed; a command the operator typed themself is never wrapped.

Older agents: gateways that announce `pi-host-v1` (or `pi-live-v1` together with `pi-chat-bindings`) keep working through PI's
own routes. `pi-live-v1` alone means nothing (older Hayate agents announced it by mistake) and never enables a control.
