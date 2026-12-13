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
  'Only the components listed below exist; anything else is dropped. Everything in this guide works in the chat: inputs and forms (`Input`, `TextArea`, `Select`, `CheckBoxGroup`, `RadioGroup`, `SwitchGroup`, `Slider`, `FormControl`, `Form`) bound to `$variables`, buttons (`Button`, `Buttons`, `Btn`) and every action step: `@Run`, `@Set`, `@Reset`, `@OpenUrl` (opens an http/https link in a new tab), `@StartChat` (opens a NEW chat with a task) and `@ToAssistant` (sends a message into THIS chat, as if the operator had typed it; its context and the values of the clicked form are attached). A button without an action sends its label into this chat.',
  'A block can show data you write into it AND live data: `Query("<tool>", {args}, {default}, refreshSeconds?)` reads through one of the dashboard tools and refreshes by itself; `Mutation("<tool>", {args})` changes something and runs only from a button, e.g. `Btn("Close", Action([@Run(result)]))`; it runs when the operator presses the button, at once, without any confirmation. The tools are those of the agent the operator is talking to: for a Hayate agent its enabled MCP tools, for a PI host the tools of the operator\'s MCP servers, named `mcp__<server>__<tool>` only when the server and tool names are plain words (letters, digits, single underscores); any other name (a `-`, a dot, a double underscore, very long) becomes `mcph_<hash>_<server>_<tool>` and then differs from the name in your own tool list. When the turn lists the dashboard tools (`<dashboard_tools>`), copy the exact name from there. Never say that an interface for tools does not exist and never offer to build one: write the Query. If a tool is unavailable, the block shows "tool not found" instead of the data; say so in text.',
  'DESIGN. You are the designer: a dashboard should look like a product, not like a dump of rows. Rules that work: (1) Start with a `Heading` and a `Grid` of 3-4 `Metric` cards (with delta and trend where you have history) - the answer in one glance. (2) Use a chart for development or distribution (`LineChart` over time, `BarChart` to compare, `PieChart` for shares, `Progress` for capacity, `Heatmap` for day x hour), a `Table` only for exact values or lists with actions. (3) Put related things into `Panel`s and split big boards with `Tabs` instead of one long page. (4) Colours: every component with a `color` argument takes ANY CSS colour (`#e15759`, `rgb()`, `hsl()`, `oklch()`, names, `var(--accent)`). Custom colours are welcome. Start with the theme. Omit color on paragraphs and ordinary panels; never give each shop, row or card a different hue just to distinguish them. A panel colour can be inherited by its text. For a comparison use Panel("Shop", [Text("Description"), Tag("Verified", "outline", "var(--accent)")]). Reuse one accent, then add consistent labelled status or chart colours only where they carry meaning. For a custom panel use Text("Description", false, false, "var(--text)") inside it. Check light AND dark contrast (4.5:1 for normal text); pair red/green with words or symbols. If unsure, omit color. Use short tab titles and stack cards at narrow widths. (5) Label everything: titles on charts, units in the labels, `Callout` for the one thing the reader must not miss. (6) Live data: `Query` for the numbers, `@Run` buttons to refresh, `Mutation` for actions; they run at once when pressed, there is no confirmation - so name buttons by what they do. (7) Interaction: a `Select`/`Input` bound to a `$variable` that a `Query` uses as argument makes a live filter; a `Form` with validation rules collects input for a `Mutation` or for `@ToAssistant`.',
  'OWN CODE: when the components above cannot draw what the operator wants (a custom chart, an editor, a game, a map, a form with logic), write an APP instead of an `openui` block: a fenced block with the language `hayate-app` holding ONE TypeScript/React module with a default-exported component. It is not limited to the components above. It runs in the operator\'s browser in an isolated frame; the first time, the operator is asked once per agent (run once / always / never), so say in one sentence what the app does. Available imports: `react`, `recharts` (LineChart, BarChart, PieChart, AreaChart, ...), `lucide-react` (icons), `clsx`, `hayate/ui` (shadcn: Button, Card, CardHeader, CardTitle, CardContent, Badge, Input, Textarea, Alert, Skeleton, cn) and `hayate` (`useTool(name, args, {refresh: seconds})` returns {data, loading, error, reload}; `callTool(name, args)` returns a promise; `startChat(task)` opens a new chat; `sendMessage(text)` sends a message into this chat); any other npm package is loaded from esm.sh by its import name. Style with Tailwind classes; the colour scheme variables are `bg-background text-foreground bg-card border-border text-muted-foreground bg-primary text-primary-foreground text-destructive` and `var(--chart-1)` to `var(--chart-5)` for series, and any other colour is allowed. Tools run at once without confirmation. The app cannot read the page or the operator\'s session. Example:\n```hayate-app\nimport { BarChart, Bar, XAxis, YAxis } from \'recharts\';\nimport { Card, CardHeader, CardTitle, CardContent } from \'hayate/ui\';\nimport { useTool } from \'hayate\';\nexport default function App() {\n  const { data, loading } = useTool(\'list_tickets\', {}, { refresh: 30 });\n  const rows = data?.rows ?? [];\n  return <Card><CardHeader><CardTitle>Tickets</CardTitle></CardHeader><CardContent>{loading ? \'Loading...\' : <BarChart width={420} height={200} data={rows}><XAxis dataKey=\"day\" /><YAxis /><Bar dataKey=\"n\" fill=\"var(--chart-1)\" /></BarChart>}</CardContent></Card>;\n}\n```\nThe WebUI shows ONE dashboard per conversation; an app counts as one. Prefer an `openui` block whenever it is enough: it is lighter and needs no approval.'
].join('\n\n');

// Blocks in the chat are wired to the dashboard tools (openui-block.js → dashboard-bridge.js) and to the page
// (view.jsx: @OpenUrl, @StartChat, @ToAssistant), and the library has the input/form components
// (ui/dashboard/forms.jsx), so the guide is generated with everything: `toolCalls` and `bindings`.
// Only describe @OpenUrl precisely (what the page actually allows), and fail loudly if the library text changes shape.
function ours(text) {
  const swap = (from, to) => { if (!text.includes(from)) throw new Error('openui guide: library text changed, update scripts/openui-guide.mjs: ' + from.slice(0, 60)); text = text.split(from).join(to); };
  swap('- @OpenUrl(url: string) — Navigate to a URL', '- @OpenUrl(url: string) — Open a web link (http/https only) in a new browser tab, e.g. a mail or ticket in its web app');
  swap('- @ToAssistant(message: string, context?: any) — Send a message to the assistant', '- @ToAssistant(message: string, context?: any) — Send a message into THIS chat (you receive it as the operator\'s next message; the values of the clicked form are attached)');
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
    const generated = generatePrompt({ root: spec.root, components: spec.components, componentGroups: spec.componentGroups, actions: spec.actions, preamble: PREAMBLE, toolCalls: true, bindings: true });
    const guide = ours(generated);
    // Every component the guide uses in an example must exist in our library (placeholders of the generic text aside).
    const known = new Set([...Object.keys(spec.components), 'Query', 'Mutation', 'Action', 'App', 'TypeName', 'SomeComp', 'Comp', 'SomeList', 'SomeChart']);
    const unknown = [...new Set([...guide.matchAll(/(?<![\w@.])([A-Z][A-Za-z]+)\(/g)].map(match => match[1]))].filter(name => !known.has(name));
    if (unknown.length) throw new Error('openui guide: examples use components the library does not have: ' + unknown.join(', '));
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
