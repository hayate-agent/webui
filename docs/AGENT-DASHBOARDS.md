# Dashboards for agents: how to build interfaces in the Hayate WebUI

**Audience: any agent** (PI, Hayate, Hermes, anything else the operator connects). If you were pointed at this
file, you can build live dashboards for the operator. Read this page, then
[`AGENT-DASHBOARD-REFERENCE.md`](AGENT-DASHBOARD-REFERENCE.md) (every component and its exact syntax,
generated from the code).

The operator reads your conversation in the WebUI. Whatever you write in a normal assistant message is
rendered by the WebUI, so you need no tool, no file and no permission to show an interface: you write a
fenced code block and the WebUI draws it.

## 1. Two things you can write

| | OpenUI block | Agent app |
|---|---|---|
| Fence | ```` ```openui ```` | ```` ```hayate-app ```` |
| You write | a short declarative program (components, queries) | one TypeScript/React module |
| Good for | status boards, key figures, tables, charts, buttons that call tools | anything the components cannot draw: custom charts, editors, games, maps, forms with logic |
| Runs | in the WebUI page, with the component library | in an isolated frame, any library |
| Operator question | none | once per agent: run once / always / never |

Start with an OpenUI block. It is lighter and needs no approval. Write an app when the components genuinely cannot express it (section 5).

## 2. OpenUI blocks (available now)

- The WebUI keeps **one dashboard per conversation**, shown beside or above the chat. The newest `openui`
  block replaces it; the operator can page back to earlier versions. In the chat itself a block is only a small chip.
- **Components:** layout (`Stack`, `Grid`, `Tabs`/`TabPanel`, `Panel`, `Heading`, `Text`, `Divider`, `Callout`),
  figures (`Metric` with delta and trend, `Progress`, `Tag`, `Notice`), charts (`LineChart` also as area,
  `BarChart` grouped/stacked/horizontal, `PieChart` as donut, `Sparkline`, `Heatmap`), data (`Table`), inputs and
  forms (`Input`, `TextArea`, `Select`, `CheckBoxGroup`, `RadioGroup`, `SwitchGroup`, `Slider`, `FormControl`, `Form`
  with validation rules) and buttons (`Button`, `Buttons`, `Btn`). Exact signatures: the reference.
- **Interaction:** `$variables` bound to inputs (live filters: a `Select` value as `Query` argument re-runs it),
  and every action step: `@Run`, `@Set`, `@Reset`, `@OpenUrl` (http/https in a new tab), `@StartChat` (a NEW chat
  with a task) and `@ToAssistant("message", context?)` (a message into THIS chat, with its context and the clicked
  form's values attached; a button without an action sends its label). Nothing of OpenUI is switched off.
- **Live data:** `Query("<tool>", {args}, {default}, refreshSeconds?)` reads through a dashboard tool and
  refreshes by itself. `Mutation("<tool>", {args})` changes something when a button runs it.
- **No confirmation, ever.** A button runs at once. The operator wants dashboards that act. Do not add
  "are you sure?" screens of your own for ordinary actions.
- **Colours are free.** Every series, slice, metric, tag and panel accepts any CSS colour (`#hex`, `rgb`, `hsl`,
  `oklch`, names, `var(--accent)`). Without one, the palette of the operator's selected colour scheme is used.
  Use colour for meaning (red = bad, green = good), not decoration.
- **Design like a product:** a `Heading`, a `Grid` of 3-4 `Metric` cards with trend, one or two charts, then
  the detail table. Charts instead of tables whenever there is a time series or a share. `Tabs` for long pages.

## 3. Dashboard tools (what Query/Mutation can call)

A dashboard may call **every tool its agent offers**. The agent decides what that is:

| Agent kind | Tools a dashboard can call |
|---|---|
| PI host | `list_sessions` plus the MCP servers in the host's `~/.pi/agent/mcp.json`, named `mcp__<server>__<tool>` |
| Hayate agent (Peter, example, Akira, Che, Randy, ...) | the tools of the agent's own MCP servers (plugin `workspace`); `"dashboardTools": "off"` in `workspace.json` switches them off |
| Hermes | the MCP servers in the Hermes profile's `config.yaml` (`mcp_servers`), with the same names (`mcp__<server>__<tool>`), read/write marks and limits as PI. `tools.include`/`tools.exclude` are honoured; `${NAME}` comes from the environment or the profile's `.env`. An `auth: oauth` server is available only while Hermes holds a valid token for it (the connector never refreshes it). Nothing configured means an empty list; dashboards still render and `StartChat` works |

Rules that always hold: only offered tools exist (unknown name = "tool not found"); a tool is `read` when its MCP
server declares `readOnlyHint` (checked again when it runs), otherwise `write`; results above 150 000 bytes are
refused. Details: [`DASHBOARD-TOOLS.md`](DASHBOARD-TOOLS.md).

Tool names: `mcp__<server>__<tool>` only when server and tool are plain words (letters, digits, single underscores).
Anything else (`mail-imap`, `list-messages`, a dot, a double underscore, more than 80 characters) is
`mcph_<hash>_<server>_<tool>` on the dashboard, while the model's own tool list shows e.g. `mcp__mail_imap__list`.
A Hayate agent gets those differing names with every WebUI turn (`<dashboard_tools>` in the turn instructions);
other agents must take the name from the dashboard tool list, not from their own tool list.

## 4. Actions from a dashboard into a conversation

- `StartChat("task")`, and the task buttons of a `Table`: start a **new chat** with that task on the same agent.
- `@ToAssistant("message", context?)`, and a `Button`/`Btn` without an action: send a message into **this chat**,
  as if the operator had typed it (`message`, then `Context: …` and `Form "<name>": {…}` with the clicked form's
  values). The agent answers it like any other turn; the answer can be a new dashboard.
- `Btn("Open", @OpenUrl("https://…"))`: opens a web link in a new tab (only `http`/`https`, no credentials in the
  URL, `noopener,noreferrer`). Anything else is ignored.
- `@Run`, `@Set`, `@Reset` run inside the dashboard (re-read a Query, run a Mutation, change or reset a `$variable`).

## 5. Agent apps (`hayate-app`)

```tsx
```hayate-app
import { BarChart, Bar, XAxis, YAxis } from 'recharts';
import { Card, CardHeader, CardTitle, CardContent } from 'hayate/ui';
import { useTool } from 'hayate';
export default function App() {
  const { data, loading } = useTool('list_tickets', {}, { refresh: 30 });
  const rows = data?.rows ?? [];
  return <Card><CardHeader><CardTitle>Tickets</CardTitle></CardHeader>
    <CardContent>{loading ? 'Loading...' : <BarChart width={420} height={200} data={rows}><XAxis dataKey="day" /><YAxis /><Bar dataKey="n" fill="var(--chart-1)" /></BarChart>}</CardContent></Card>;
}
```
```

- **What it is:** ONE TypeScript module with a default-exported React component. JSX and types are compiled in the browser.
- **Imports:** `react`, `recharts`, `lucide-react`, `clsx`; `hayate/ui` (shadcn: `Button`, `Card*`, `Badge`, `Input`, `Textarea`,
  `Alert*`, `Skeleton`, `cn`); `hayate` (`useTool(name, args, {refresh})` returns `{data, loading, error, reload}`, `callTool(name, args)`,
  `startChat(task)` opens a new chat with that task, `sendMessage(text)` sends a message into this chat). Any other npm package is loaded from esm.sh by its import name.
- **Style:** Tailwind classes. Scheme-aware names: `bg-background text-foreground bg-card border-border text-muted-foreground bg-primary
  text-primary-foreground text-destructive`; series colours `var(--chart-1)` .. `var(--chart-10)`. Any other colour is allowed too.
- **Tools:** the same tools as an OpenUI block (section 3), called at once, no confirmation.
- **Isolation:** the app runs in a sandboxed iframe with an opaque origin. It cannot read the WebUI page, the cookies or the
  storage, and it cannot call anything except the tools of its own agent through `hayate`. It may use the internet (`fetch`, esm.sh).
- **The one question:** the first app of an agent shows a card with *Run once*, *Always for this agent* and *Never*; the program is shown as
  code behind it. The answer is stored per agent in the operator's browser. Say in one sentence what the app does.
- **Dashboard:** an app counts as the conversation's dashboard, like an `openui` block: the newest one replaces the previous one.
- **Limits:** source up to 200 000 characters, at most 8 apps running at once, height follows the content (up to 4000 px).

## 6. How an agent gets this knowledge

| Agent kind | Guide |
|---|---|
| PI (connector installed) | injected into the system prompt on every turn (`<webui_openui>`), generated from the library |
| Hayate agent | bundled with the `workspace` plugin (`workspace/openui-guide.mjs`), delivered with plugin updates |
| Hermes (WebUI connector) | injected on every WebUI turn, model-only, from the same generated guide (`hermes-adapter/openui.mjs`): `native-runs` as the run's `instructions` (ephemeral system prompt), `gateway-plugin` as the event's `channel_prompt`, `canonical` as the turn's `api_text` (the stored user row stays the typed text) |
| Anything else | not injected. Point the agent at this file and at `AGENT-DASHBOARD-REFERENCE.md` |

The reference is generated by `node scripts/openui-guide.mjs --doc`; a test fails when it is stale, so it
always matches the components the WebUI really draws.
