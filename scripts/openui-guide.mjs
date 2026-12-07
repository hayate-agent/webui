// Generates pi-adapter/openui-guide.mjs: the text that tells an agent the WebUI renders ```openui
// blocks and which components exist. It comes straight from the component library, so a new or
// changed component can never be missing from what the agent is told. `--check` fails if the
// committed file is stale (used by the test suite).
import { build } from 'esbuild';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { generatePrompt } from '@openuidev/react-lang';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'pi-adapter/openui-guide.mjs');

const PREAMBLE = [
  'The operator reads this conversation in the Hayate WebUI. There, a fenced code block with the language `openui` is not shown as code but rendered as a live interface (cards, key figures, tables, tags).',
  'Use it when a table, a set of figures or a status overview is clearer than prose: write the block with the exact syntax below, and add one short sentence of text around it. Do not use it for ordinary answers. Other clients (terminal, Matrix) show the block as plain code, so never rely on it alone for something the operator must not miss.',
  'The WebUI keeps ONE dashboard per conversation, shown above the chat: the newest `openui` block REPLACES the dashboard on screen (the operator can page back to earlier versions; in the chat itself each block only shows as a small link). So every block must be the COMPLETE dashboard as it should look now, never a fragment or an addition to an earlier block, and you never need several blocks side by side in one answer. To change the dashboard, answer with a new complete block.',
  'Only the components listed below exist; anything else is dropped. The button is called `Btn` (there is no `Button`, `Select`, `Form`, `Input` or `TextContent`, and no `$variables`: arguments are fixed values).',
  'A block can show data you write into it AND live data: `Query("<tool>", {args}, {default}, refreshSeconds?)` reads through one of the dashboard tools and refreshes by itself; `Mutation("<tool>", {args})` changes something and runs only from a button, e.g. `Btn("Close", Action([@Run(result)]))`; it runs when the operator presses the button, at once, without any confirmation. The tools are those of the agent the operator is talking to: for a Hayate agent its enabled MCP tools, for a PI host the tools of the operator\'s MCP servers, named `mcp__<server>__<tool>` only when the server and tool names are plain words (letters, digits, single underscores); any other name (a `-`, a dot, a double underscore, very long) becomes `mcph_<hash>_<server>_<tool>` and then differs from the name in your own tool list. When the turn lists the dashboard tools (`<dashboard_tools>`), copy the exact name from there. Never say that an interface for tools does not exist and never offer to build one: write the Query. If a tool is unavailable, the block shows "tool not found" instead of the data; say so in text.',
  'DESIGN. You are the designer: a dashboard should look like a product, not like a dump of rows. Rules that work: (1) Start with a `Heading` and a `Grid` of 3-4 `Metric` cards (with delta and trend where you have history) - the answer in one glance. (2) Use a chart for development or distribution (`LineChart` over time, `BarChart` to compare, `PieChart` for shares, `Progress` for capacity, `Heatmap` for day x hour), a `Table` only for exact values or lists with actions. (3) Put related things into `Panel`s and split big boards with `Tabs` instead of one long page. (4) Colours: every component with a `color` argument takes ANY CSS colour (`#e15759`, `rgb()`, `hsl()`, `oklch()`, names, `var(--accent)`). The selected colour scheme is only the default, you are free to deviate: use colour for meaning (red = broken, orange = warning, green = healthy) or for a brand, and keep to 3-5 hues per board. (5) Label everything: titles on charts, units in the labels, `Callout` for the one thing the reader must not miss. (6) Live data: `Query` for the numbers, `@Run` buttons to refresh, `Mutation` for actions; they run at once when pressed, there is no confirmation - so name buttons by what they do.',
  'OWN CODE: when the components above cannot draw what the operator wants (a custom chart, an editor, a game, a map, a form with logic), write an APP instead of an `openui` block: a fenced block with the language `hayate-app` holding ONE TypeScript/React module with a default-exported component. It is not limited to the components above. It runs in the operator\'s browser in an isolated frame; the first time, the operator is asked once per agent (run once / always / never), so say in one sentence what the app does. Available imports: `react`, `recharts` (LineChart, BarChart, PieChart, AreaChart, ...), `lucide-react` (icons), `clsx`, `hayate/ui` (shadcn: Button, Card, CardHeader, CardTitle, CardContent, Badge, Input, Textarea, Alert, Skeleton, cn) and `hayate` (`useTool(name, args, {refresh: seconds})` returns {data, loading, error, reload}; `callTool(name, args)` returns a promise; `startChat(task)` opens a new chat); any other npm package is loaded from esm.sh by its import name. Style with Tailwind classes; the colour scheme variables are `bg-background text-foreground bg-card border-border text-muted-foreground bg-primary text-primary-foreground text-destructive` and `var(--chart-1)` to `var(--chart-5)` for series, and any other colour is allowed. Tools run at once without confirmation. The app cannot read the page or the operator\'s session. Example:\n```hayate-app\nimport { BarChart, Bar, XAxis, YAxis } from \'recharts\';\nimport { Card, CardHeader, CardTitle, CardContent } from \'hayate/ui\';\nimport { useTool } from \'hayate\';\nexport default function App() {\n  const { data, loading } = useTool(\'list_tickets\', {}, { refresh: 30 });\n  const rows = data?.rows ?? [];\n  return <Card><CardHeader><CardTitle>Tickets</CardTitle></CardHeader><CardContent>{loading ? \'Loading...\' : <BarChart width={420} height={200} data={rows}><XAxis dataKey=\"day\" /><YAxis /><Bar dataKey=\"n\" fill=\"var(--chart-1)\" /></BarChart>}</CardContent></Card>;\n}\n```\nThe WebUI shows ONE dashboard per conversation; an app counts as one. Prefer an `openui` block whenever it is enough: it is lighter and needs no approval.'
].join('\n\n');

// Blocks in the chat are wired to the dashboard tools (openui-block.js → dashboard-bridge.js), so the guide
// describes Query / Mutation / Btn as the library generates them (`toolCalls: true`). `$bindings` (filters, forms)
// need components this library does not have, so those sections stay out.

// The library's generic examples use components and steps of a bigger kit. Ours are `Btn` and `Notice`/`Tag`; there is no
// text component, no `@Reset`/`@Set` (no $bindings) and `@ToAssistant` is not wired in the chat. `@OpenUrl` is (http/https links open in
// a new tab, ui/dashboard/open-url.js), so it stays in the guide with our `Btn`. Rewrite the examples,
// and fail loudly (so the guide can never silently drift) if the library text changes shape.
function ours(text) {
  const swap = (from, to) => { if (!text.includes(from)) throw new Error('openui guide: library text changed, update scripts/openui-guide.mjs: ' + from.slice(0, 60)); text = text.split(from).join(to); };
  swap('Button("Refresh", Action([@Run(query1), @Run(query2)]), "secondary")', 'Btn("Refresh", Action([@Run(query1), @Run(query2)]))');
  swap('result.status == "loading" ? TextContent("Saving...") : null', 'result.status == "loading" ? Tag("Saving...") : null');
  swap('Button("Ask", @ToAssistant("Tell me more"))', 'Btn("Refresh", @Run(query))');
  swap('Button("Read", Action([@OpenUrl("https://example.com"), @ToAssistant("Summarize this page")]))', 'Btn("Close", Action([@Run(result), @Run(query)]))');
  swap('viewBtn = Button("View", @OpenUrl("https://example.com"))', 'openBtn = Btn("Open", @OpenUrl("https://example.com"))');
  swap('Button("Go", onSubmit) and Button("Go", Action([...]))', 'Btn("Go", onSubmit) and Btn("Go", Action([...]))');
  swap('submitBtn = Button("Create", Action([@Run(createResult), @Run(data), @Reset($title)]))', 'submitBtn = Btn("Create", Action([@Run(createResult), @Run(data)]))');
  swap('onSubmit = Action([@Run(result), @Run(data), @Reset($binding)])', 'onSubmit = Action([@Run(result), @Run(data)])');
  // Lines that describe things this library cannot do in the chat: drop them instead of teaching the agent wrong syntax.
  const drop = pattern => { const before = text; text = text.split('\n').filter(line => !pattern.test(line)).join('\n'); if (text === before) throw new Error('openui guide: library text changed, update scripts/openui-guide.mjs: ' + pattern); };
  drop(/^- @ToAssistant\(/);
  swap('- @OpenUrl(url: string) — Navigate to a URL', '- @OpenUrl(url: string) — Open a web link (http/https only) in a new browser tab, e.g. a mail or ticket in its web app');
  swap('(@Run, @ToAssistant, @OpenUrl, @StartChat)', '(@Run, @OpenUrl, @StartChat)');
  swap('Example — mutation + refresh + reset (PREFERRED pattern):\n```\n$binding = "default"\nresult = Mutation("tool_name", {field: $binding})\ndata = Query("tool_name", {}, {rows: []})\nonSubmit = Action([@Run(result), @Run(data)])\n```', 'Example — change something, then re-read (PREFERRED pattern):\n```\nresult = Mutation("tool_name", {id: 42})\ndata = Query("tool_name", {}, {rows: []})\nonClose = Action([@Run(result), @Run(data)])\n```');
  swap('Example — simple nav:\n```\nopenBtn = Btn("Open", @OpenUrl("https://example.com"))\n```', 'Example — open a link (only http/https; opens in a new tab):\n```\nopenBtn = Btn("Open", @OpenUrl("https://example.com"))\n```');
  swap('{arg1: value, arg2: $binding}', '{arg1: value}');
  swap('Second arg: arguments object (may reference $bindings — re-fetches automatically on change)', 'Second arg: arguments object');
  swap('{arg1: $binding, arg2: "value"}', '{arg1: 42, arg2: "value"}');
  swap('Second arg: arguments object (evaluated with current $binding values at click time)', 'Second arg: arguments object');
  swap('createResult = Mutation("create_tool", {title: $title})', 'createResult = Mutation("create_tool", {title: "New"})');
  swap('2. $variable declarations — state ready for bindings\n3. Query statements — defaults resolve immediately so components render with data\n4. Component definitions — fill in with data already available\n5. Data values — leaf content last', '2. Query statements — defaults resolve immediately so components render with data\n3. Component definitions — fill in with data already available\n4. Data values — leaf content last');
  drop(/^8\. String concatenation/);
  swap('Buttons without an action automatically send their label to the assistant (equivalent to @ToAssistant(label)).\n', '');
  // Numbered syntax rules stay gapless after the drops above.
  let n = 0; text = text.replace(/^(\d+)\. (?=[A-Z`])/gm, (all, num, offset) => { const rules = text.indexOf('## Syntax Rules'), end = text.indexOf('## Component Signatures'); return offset > rules && offset < end ? `${++n}. ` : all; });
  return text;
}

export async function renderGuide() {
  const scratch = await mkdtemp(path.join(root, '.openui-guide-'));
  try {
    const out = path.join(scratch, 'library.mjs');
    await build({ entryPoints: [path.join(root, 'dashboard/public/ui/dashboard/library.jsx')], bundle: true, format: 'esm', platform: 'node',
      outfile: out, jsx: 'automatic', external: ['react', 'react-dom'], logLevel: 'error' });
    const { dashboardLibrary } = await import(pathToFileURL(out).href);
    const spec = dashboardLibrary.toSpec();
    const generated = generatePrompt({ root: spec.root, components: spec.components, componentGroups: spec.componentGroups, actions: spec.actions, preamble: PREAMBLE, toolCalls: true, bindings: false });
    const guide = ours(generated);
    const sha = createHash('sha256').update(guide).digest('hex');
    return `// GENERATED by scripts/openui-guide.mjs from dashboard/public/ui/dashboard/library.jsx. Do not edit; run \`node scripts/openui-guide.mjs\`.\nexport const OPENUI_GUIDE_SHA256 = ${JSON.stringify(sha)};\nexport const OPENUI_GUIDE = ${JSON.stringify(guide)};\n`;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

// docs/AGENT-DASHBOARD-REFERENCE.md: the same text an agent gets injected, as a document any agent (Hermes, a Hayate agent, a
// PI session without the connector) can be pointed at. Generated, so it can never differ from the library.
export async function renderReference() {
  const { OPENUI_GUIDE } = await import(pathToFileURL(target).href + '?v=' + Date.now());
  return `<!-- GENERATED by scripts/openui-guide.mjs --doc from the component library. Do not edit; run \`node scripts/openui-guide.mjs --doc\`. -->\n# Dashboard block reference (generated)\n\nThis is the exact text the WebUI hands to agents that get it automatically. Read docs/AGENT-DASHBOARDS.md first.\n\n---\n\n${OPENUI_GUIDE}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--doc')) {
    const doc = path.join(root, 'docs/AGENT-DASHBOARD-REFERENCE.md'), text = await renderReference();
    if (process.argv.includes('--check')) { if (await readFile(doc, 'utf8').catch(() => '') !== text) { console.error(`${doc} is stale: run node scripts/openui-guide.mjs --doc`); process.exitCode = 1; } }
    else await writeFile(doc, text);
    process.exit(process.exitCode ?? 0);
  }
  const text = await renderGuide();
  // `--out <file>` writes a copy for another repository (the Hayate workspace plugin) and checks it with --check.
  const outIndex = process.argv.indexOf('--out');
  const file = outIndex > 0 ? path.resolve(process.argv[outIndex + 1]) : target;
  if (process.argv.includes('--check')) {
    const current = await readFile(file, 'utf8').catch(() => '');
    if (current !== text) { console.error(`${file} is stale: run node scripts/openui-guide.mjs${outIndex > 0 ? ' --out ' + file : ''}`); process.exitCode = 1; }
  } else await writeFile(file, text);
}
