// OpenUI component library for dashboards: only OUR shadcn components are registered, so a model
// can compose nothing else (an unknown component is dropped by the parser). Do not import
// `@openuidev/react-ui` here: it injects styles at runtime (goober), which our CSP forbids.
import { useContext, useState } from 'react';
import { defineComponent, defineAction, createLibrary, action, useTriggerAction } from '@openuidev/react-lang';
import { z } from 'zod/v4';
import { Card, CardContent, CardHeader, CardTitle } from '../shadcn/card';
import { Badge } from '../shadcn/badge';
import { Alert } from '../shadcn/alert';
import { buttonVariants } from '../shadcn/button';
import { cn } from '../../lib/utils';
import { StartChatContext, cleanTask, taskTitle } from './start-chat.js';
import { BarChart, Colored, Heatmap, LineChart, PieChart, Progress, Sparkline, cleanColor } from './charts.jsx';

const color = z.string().optional().describe('any CSS colour: #hex, rgb(), hsl(), oklch(), a name, or var(--accent); default follows the selected colour scheme');
const series = z.array(z.object({ name: z.string(), values: z.array(z.number()), color })).describe('one entry per line/bar group: {name, values (same order as labels), color?}');

const Stack = defineComponent({
  name: 'Stack', description: 'Container. direction "row" lays children side by side, "column" (default) stacks them.',
  props: z.object({ children: z.array(z.any()), direction: z.enum(['row', 'column']).optional() }),
  component: ({ props, renderNode }) => <div className={cn('flex gap-3', props.direction === 'row' ? 'flex-row flex-wrap' : 'flex-col')}>{renderNode(props.children)}</div>
});
const Panel = defineComponent({
  name: 'Panel', description: 'Titled card around other components.',
  props: z.object({ title: z.string(), children: z.array(z.any()), color }),
  component: ({ props, renderNode }) => <Colored as="div" color={props.color} className="contents"><Card className="gap-3 border-t-[3px] border-t-[var(--c,var(--line))] shadow-none"><CardHeader><CardTitle className="text-base font-semibold tracking-tight">{props.title}</CardTitle></CardHeader><CardContent className="flex flex-col gap-3">{renderNode(props.children)}</CardContent></Card></Colored>
});
const Metric = defineComponent({
  name: 'Metric', description: 'One key figure: a small label above a large value. Optional: delta (e.g. "+12 %", shown green when it starts with + and red with -), trend (list of numbers drawn as a small line), color (any CSS colour of the value).',
  props: z.object({ label: z.string(), value: z.union([z.string(), z.number()]), delta: z.string().optional(), trend: z.array(z.number()).optional(), color }),
  component: ({ props }) => (
    <Colored as="div" color={props.color} className="flex min-w-32 flex-col gap-1 rounded-xl border bg-card px-4 py-3">
      <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{props.label}</span>
      <span className="text-3xl font-semibold leading-none tracking-tight tabular-nums text-[var(--c,inherit)]" data-metric={props.label}>{String(props.value)}</span>
      {props.delta ? <span className={cn('text-xs font-medium tabular-nums', props.delta.trim().startsWith('-') ? 'text-[var(--chart-4,#e15759)]' : props.delta.trim().startsWith('+') ? 'text-[var(--chart-3,#59a14f)]' : 'text-muted-foreground')}>{props.delta}</span> : null}
      {props.trend?.length > 1 ? <Sparkline values={props.trend} color={props.color} /> : null}
    </Colored>
  )
});
const Tag = defineComponent({
  name: 'Tag', description: 'Small status label. variant: default | secondary | destructive | outline. Optional color: any CSS colour (overrides the variant).',
  props: z.object({ text: z.string(), variant: z.enum(['default', 'secondary', 'destructive', 'outline']).optional(), color }),
  component: ({ props }) => cleanColor(props.color)
    ? <Colored as="span" color={props.color} className="inline-flex self-start justify-self-start"><Badge variant="outline" className="border-[var(--c)] bg-[color-mix(in_srgb,var(--c)_16%,transparent)] text-[var(--c)]">{props.text}</Badge></Colored>
    : <Badge variant={props.variant ?? 'secondary'} className="self-start justify-self-start">{props.text}</Badge>
});
const Notice = defineComponent({
  name: 'Notice', description: 'Highlighted message for problems.',
  props: z.object({ text: z.string() }),
  component: ({ props }) => <Alert variant="destructive">{props.text}</Alert>
});
const Table = defineComponent({
  name: 'Table', description: 'Table. columns are header names, rows are arrays of cell values (same order as columns). Optional tasks: one task text per row (same order, "" = none) - each row then gets a button that starts that task in a NEW chat; the fourth argument is the button label (default "Start"). A row without a task gets no button. Use this when the operator should be able to pick one item (a ticket, a mail) and have it worked on: the click opens a new chat that gets the task text, so write each task as a complete instruction including the id, e.g. "Work on ticket #59689: ...".',
  props: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.union([z.string(), z.number()]))), tasks: z.array(z.string()).optional(), taskLabel: z.string().optional() }),
  component: ({ props }) => {
    const start = useContext(StartChatContext), tasks = props.tasks ?? [];
    const withTasks = !!start && tasks.some(task => cleanTask(task));
    return (
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full border-collapse text-left text-sm"><thead><tr className="bg-[color-mix(in_srgb,var(--line)_45%,var(--bg))]">{props.columns.map(name => <th key={name} className="whitespace-nowrap px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{name}</th>)}{withTasks && <th className="px-3 py-2" aria-label="Start a task" />}</tr></thead>
          <tbody>{props.rows.map((row, index) => <tr key={index} className="border-t even:bg-[color-mix(in_srgb,var(--line)_30%,var(--bg))] hover:bg-[color-mix(in_srgb,var(--line)_60%,var(--bg))]">{row.map((cell, i) => <td key={i} className={cn('px-3 py-2 align-top', shortCell(row[i], props.rows, i) && 'whitespace-nowrap tabular-nums')}>{String(cell)}</td>)}{withTasks && <td className="whitespace-nowrap px-3 py-2 text-right align-top">{cleanTask(tasks[index]) && <TaskButton label={props.taskLabel || 'Start'} task={tasks[index]} />}</td>}</tr>)}</tbody></table>
      </div>
    );
  }
});
// A column whose cells are all short (ids, states, scores) never wraps; a long text column takes the remaining width.
function shortCell(_cell, rows, column) { return rows.every(row => String(row[column] ?? '').length <= 16); }
// Starting is a write: the page decides (confirmation, mode). The button only reports the outcome and cannot be clicked twice.
function TaskButton({ label, task }) {
  const start = useContext(StartChatContext);
  const [state, setState] = useState('idle');
  if (!start) return null;
  const run = async () => {
    if (state === 'working') return;
    setState('working');
    try { setState((await start({ prompt: task, title: taskTitle(task) })) === false ? 'idle' : 'started'); } catch { setState('failed'); }
  };
  return <button type="button" disabled={state === 'working'} data-start-task="" title={taskTitle(task)} className={buttonVariants({ variant: state === 'started' ? 'secondary' : 'outline', size: 'sm' })} onClick={() => { void run(); }}>{state === 'working' ? 'Starting…' : state === 'started' ? 'Started' : state === 'failed' ? 'Failed - retry' : label}</button>;
}

const Heading = defineComponent({
  name: 'Heading', description: 'Section heading. level 1 | 2 | 3 (default 2). Optional color.',
  props: z.object({ text: z.string(), level: z.number().optional(), color }),
  component: ({ props }) => <Colored as="div" color={props.color} role="heading" aria-level={Math.min(3, Math.max(1, props.level ?? 2))} className={cn('font-semibold tracking-tight text-[var(--c,inherit)]', (props.level ?? 2) === 1 ? 'text-2xl' : (props.level ?? 2) === 3 ? 'text-sm uppercase tracking-wide text-muted-foreground' : 'text-lg')}>{props.text}</Colored>
});
const Text = defineComponent({
  name: 'Text', description: 'A paragraph of plain text. Optional: muted (true = grey small print), color, bold.',
  props: z.object({ text: z.string(), muted: z.boolean().optional(), bold: z.boolean().optional(), color }),
  component: ({ props }) => <Colored as="p" color={props.color} className={cn('m-0 whitespace-pre-wrap text-sm leading-relaxed text-[var(--c,inherit)]', props.muted && 'text-xs text-muted-foreground', props.bold && 'font-semibold')}>{props.text}</Colored>
});
const Callout = defineComponent({
  name: 'Callout', description: 'Highlighted note. tone: info (default) | success | warning | danger. Optional title and color (overrides the tone).',
  props: z.object({ text: z.string(), title: z.string().optional(), tone: z.enum(['info', 'success', 'warning', 'danger']).optional(), color }),
  component: ({ props }) => {
    const tone = { info: '#4e79a7', success: '#59a14f', warning: '#f28e2b', danger: '#e15759' }[props.tone ?? 'info'];
    return <Colored as="div" color={cleanColor(props.color) ?? tone} role="note" className="rounded-lg border-l-4 border-l-[var(--c)] bg-[color-mix(in_srgb,var(--c)_10%,var(--bg))] px-3 py-2 text-sm">{props.title ? <div className="font-semibold">{props.title}</div> : null}<div className="whitespace-pre-wrap">{props.text}</div></Colored>;
  }
});
const Grid = defineComponent({
  name: 'Grid', description: 'Children in equal columns (columns 1-6, default 3); wraps to fewer columns on narrow screens.',
  props: z.object({ children: z.array(z.any()), columns: z.number().optional() }),
  component: ({ props, renderNode }) => <div className={cn('grid gap-3', { 1: 'grid-cols-1', 2: 'grid-cols-1 sm:grid-cols-2', 3: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3', 4: 'grid-cols-2 lg:grid-cols-4', 5: 'grid-cols-2 lg:grid-cols-5', 6: 'grid-cols-2 lg:grid-cols-6' }[Math.min(6, Math.max(1, Math.round(props.columns ?? 3)))])}>{renderNode(props.children)}</div>
});
const Divider = defineComponent({ name: 'Divider', description: 'Thin separator line.', props: z.object({}), component: () => <hr className="my-1 border-t" /> });
const TabPanel = defineComponent({
  name: 'TabPanel', description: 'One tab: its title and content. Only used inside Tabs.',
  props: z.object({ title: z.string(), children: z.array(z.any()) }),
  component: ({ props, renderNode }) => <div className="flex flex-col gap-3">{renderNode(props.children)}</div>
});
const Tabs = defineComponent({
  name: 'Tabs', description: 'Switchable tabs. Children are TabPanel("Title", [content...]).',
  props: z.object({ children: z.array(TabPanel.ref) }),
  component: ({ props, renderNode }) => <TabsView panels={props.children} renderNode={renderNode} />
});
function TabsView({ panels, renderNode }) {
  const [active, setActive] = useState(0);
  const list = (panels ?? []).map(panel => panel?.props ?? panel).filter(Boolean);
  const current = list[Math.min(active, list.length - 1)];
  return (
    <div className="flex flex-col gap-3">
      <div role="tablist" className="flex flex-wrap gap-1 border-b">{list.map((panel, index) => <button key={index} type="button" role="tab" aria-selected={index === active} className={cn('-mb-px rounded-t-md border-b-2 px-3 py-1.5 text-sm', index === active ? 'border-[var(--accent)] font-medium' : 'border-transparent text-muted-foreground hover:text-foreground')} onClick={() => setActive(index)}>{panel.title}</button>)}</div>
      <div role="tabpanel">{current ? renderNode(current.children) : null}</div>
    </div>
  );
}
const LineChartC = defineComponent({
  name: 'LineChart', description: 'Line chart (set area true for filled areas). labels = x axis names; series = [{name, values, color?}], one line each; values in label order. Optional title, smooth (default true), height (120-480).',
  props: z.object({ labels: z.array(z.union([z.string(), z.number()])), series, title: z.string().optional(), area: z.boolean().optional(), smooth: z.boolean().optional(), height: z.number().optional() }),
  component: ({ props }) => <LineChart {...props} />
});
const BarChartC = defineComponent({
  name: 'BarChart', description: 'Bar chart. labels = category names; series = [{name, values, color?}] (several series = grouped bars, stacked true = stacked, horizontal true = bars to the right, good for long names). Optional title, height.',
  props: z.object({ labels: z.array(z.union([z.string(), z.number()])), series, title: z.string().optional(), stacked: z.boolean().optional(), horizontal: z.boolean().optional(), height: z.number().optional() }),
  component: ({ props }) => <BarChart {...props} />
});
const PieChartC = defineComponent({
  name: 'PieChart', description: 'Pie or donut chart (donut default, donut false = full pie). labels and values in the same order; optional colors (one CSS colour per slice), title, centerLabel (small text under the total in the donut hole).',
  props: z.object({ labels: z.array(z.string()), values: z.array(z.number()), colors: z.array(z.string()).optional(), title: z.string().optional(), donut: z.boolean().optional(), centerLabel: z.string().optional() }),
  component: ({ props }) => <PieChart {...props} />
});
const SparklineC = defineComponent({
  name: 'Sparkline', description: 'Tiny trend line without axes: values = list of numbers; optional color.',
  props: z.object({ values: z.array(z.number()), color }),
  component: ({ props }) => <Sparkline {...props} />
});
const ProgressC = defineComponent({
  name: 'Progress', description: 'Progress / capacity bar: label, value, optional max (default 100), text (right side, default the percentage), color.',
  props: z.object({ label: z.string(), value: z.number(), max: z.number().optional(), text: z.string().optional(), color }),
  component: ({ props }) => <Progress {...props} />
});
const HeatmapC = defineComponent({
  name: 'Heatmap', description: 'Colour-scaled grid. rows and columns are the names; values = one array per row (same order as columns). Optional title, color (base colour).',
  props: z.object({ rows: z.array(z.string()), columns: z.array(z.string()), values: z.array(z.array(z.number())), title: z.string().optional(), color }),
  component: ({ props }) => <Heatmap {...props} />
});
const StartChat = defineAction({
  name: 'StartChat',
  description: 'Open a NEW chat of this agent and give it the task text (for "work on this ticket" buttons). The first argument is the complete task.',
  params: z.object({ prompt: z.string() })
});
const Btn = defineComponent({
  name: 'Btn', description: 'Button. The second argument is its action, for example @Run(query) to refresh data.',
  props: z.object({ label: z.string(), action: action().optional() }),
  component: ({ props }) => <ActionButton label={props.label} plan={props.action} />
});
function ActionButton({ label, plan }) {
  const trigger = useTriggerAction();
  return <button type="button" className={buttonVariants({ variant: 'outline', size: 'sm' })} onClick={() => { void trigger(label, undefined, plan); }}>{label}</button>;
}

export const dashboardLibrary = createLibrary({
  root: 'Stack',
  components: [Stack, Grid, Panel, Tabs, TabPanel, Heading, Text, Divider, Metric, Tag, Callout, Notice, Table, LineChartC, BarChartC, PieChartC, SparklineC, ProgressC, HeatmapC, Btn],
  componentGroups: [
    { name: 'Layout', components: ['Stack', 'Grid', 'Panel', 'Tabs', 'TabPanel', 'Divider'], notes: ['Grid(children, columns) for a row of cards; Tabs([TabPanel("A", [..]), TabPanel("B", [..])]) to split a big dashboard.'] },
    { name: 'Text', components: ['Heading', 'Text', 'Callout', 'Notice', 'Tag'], notes: ['Every colour argument takes ANY CSS colour; use colour to carry meaning (status, severity, brand), not decoration.'] },
    { name: 'Figures and charts', components: ['Metric', 'Sparkline', 'Progress', 'LineChart', 'BarChart', 'PieChart', 'Heatmap', 'Table'], notes: ['Prefer a chart over a table when the question is "how does it develop / how is it split"; keep a table for exact values.'] },
    { name: 'Actions', components: ['Btn'] }
  ],
  actions: [StartChat]
});
