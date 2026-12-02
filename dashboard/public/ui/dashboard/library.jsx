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

const Stack = defineComponent({
  name: 'Stack', description: 'Container. direction "row" lays children side by side, "column" (default) stacks them.',
  props: z.object({ children: z.array(z.any()), direction: z.enum(['row', 'column']).optional() }),
  component: ({ props, renderNode }) => <div className={cn('flex gap-3', props.direction === 'row' ? 'flex-row flex-wrap' : 'flex-col')}>{renderNode(props.children)}</div>
});
const Panel = defineComponent({
  name: 'Panel', description: 'Titled card around other components.',
  props: z.object({ title: z.string(), children: z.array(z.any()) }),
  component: ({ props, renderNode }) => <Card className="gap-3 shadow-none"><CardHeader><CardTitle className="text-base font-semibold tracking-tight">{props.title}</CardTitle></CardHeader><CardContent className="flex flex-col gap-3">{renderNode(props.children)}</CardContent></Card>
});
const Metric = defineComponent({
  name: 'Metric', description: 'One key figure: a small label above a large value.',
  props: z.object({ label: z.string(), value: z.union([z.string(), z.number()]) }),
  component: ({ props }) => <div className="flex min-w-28 flex-col gap-1 rounded-xl border bg-card px-4 py-3"><span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{props.label}</span><span className="text-3xl font-semibold leading-none tracking-tight tabular-nums" data-metric={props.label}>{String(props.value)}</span></div>
});
const Tag = defineComponent({
  name: 'Tag', description: 'Small status label. variant: default | secondary | destructive | outline.',
  props: z.object({ text: z.string(), variant: z.enum(['default', 'secondary', 'destructive', 'outline']).optional() }),
  component: ({ props }) => <Badge variant={props.variant ?? 'secondary'}>{props.text}</Badge>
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

export const dashboardLibrary = createLibrary({ root: 'Stack', components: [Stack, Panel, Metric, Tag, Notice, Table, Btn], actions: [StartChat] });
