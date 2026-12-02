# Agent protocol: what the dashboard asks of an agent

The dashboard never learns which harness runs below an agent (PI, a Hayate runtime, anything else that comes later).
An agent announces **neutral features**; each agent translates the requests for its own harness.

| Feature | Requests the dashboard sends | Meaning |
| --- | --- | --- |
| `working-directory-v1` | `streams` / `{action:'directories', path?}` → `{roots}` or `{directory, parent, entries}`; `streams` / `{action:'create', cwd?}` | The agent lists the folders the operator allowed and starts a chat in a chosen one. Choosing is optional: no `cwd` = the agent's own default. |
| `directory-create-v1` | `streams` / `{action:'make-directory', path, name}` → `{directory, parent}` or `{error:'exists'\|'not-allowed'\|'invalid-name'}` | The folder dialog can create the folder `name` (ONE plain segment, no slashes, no leading dot) inside the listed folder `path`; the agent checks its roots again and answers refusals as data. The new folder is opened and can be chosen. |
| `turn-control-v1` | `messages` / `{action:'send', mode:'steer'\|'followUp'}`; `messages` / `{action:'stop', streamId}` | Steer (after the next tool call), follow up (after the current turn), stop the running turn. |

Translation: the PI gateway maps them to PI's own routes (`/api/pi/dirs`, `/prompt` with `mode`, `/abort`). A Hayate agent's
workspace channel maps them to its Core commands (`/steer`, `/queue`, `/stop`) and its own folder roots. The chat keeps the
text the operator typed; a command the operator typed themself is never wrapped.

Older agents: gateways that announce `pi-host-v1` (or `pi-live-v1` together with `pi-chat-bindings`) keep working through PI's
own routes. `pi-live-v1` alone means nothing (older Hayate agents announced it by mistake) and never enables a control.
