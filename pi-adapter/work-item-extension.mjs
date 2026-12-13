import { homedir } from 'node:os';
import path from 'node:path';
import { servers, centralCall, openWakeStore, workSession } from './work-item-wake.mjs';

const str = { type: 'string', minLength: 1, maxLength: 4096 };
const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details: data });
export function registerWorkItems(
  pi,
  {
    dir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent'),
    call = centralCall,
    interval = 5000,
  } = {},
) {
  if (!pi.registerTool) return;
  let configs;
  try {
    configs = servers(dir);
  } catch {
    return;
  }
  if (!configs.length) return;
  // Avoid publishing progress to an arbitrary dashboard if several are paired.
  const mirrors = configs.filter((c) => c.mirror);
  let active;
  function close() {
    const old = active;
    active = undefined;
    if (old) {
      clearInterval(old.timer);
      old.db.close();
    }
  }
  function select(ctx, connection, task) {
    const s = active;
    if (!s || !s.live(false) || s.id !== ctx.sessionManager.getSessionId() || s.cwd !== ctx.cwd)
      throw Error('Work Items session changed');
    const name = connection || task?.split('.')[1] || (s.items.size === 1 ? [...s.items.keys()][0] : null);
    const item = s.items.get(name);
    if (!item || (task && !task.startsWith(`task.${name}.`))) throw Error('Select one WebUI connection for this task');
    return item;
  }
  pi.on('session_start', (_event, ctx) => {
    close();
    if (!ctx.sessionManager?.getSessionId || !ctx.cwd || !['tui', 'rpc'].includes(ctx.mode)) return;
    const id = ctx.sessionManager.getSessionId(),
      cwd = ctx.cwd;
    if (!id) return;
    const db = openWakeStore(dir),
      items = new Map();
    const s = { db, id, cwd, items };
    active = s;
    const live = (idle) =>
      active === s &&
      id === ctx.sessionManager.getSessionId() &&
      cwd === ctx.cwd &&
      (!idle || (ctx.isIdle() && !ctx.hasPendingMessages?.()));
    s.live = live;
    for (const config of configs) {
      const invoke = async (server, name, args) => {
        const current = servers(dir).find((v) => v.connection === server.connection && v.url === server.url);
        if (
          !current ||
          !live(false) ||
          (args?.action === 'webui.sync_progress' && !current.mirror && args.arguments?.title?.startsWith('Pi · '))
        )
          throw Error('Work Items connection no longer active');
        return call(current, name, args);
      };
      items.set(config.connection, {
        config,
        invoke,
        session: workSession({
          db,
          server: config,
          session: id,
          cwd,
          live,
          call: invoke,
          notify: (message) => pi.sendMessage(message, { triggerTurn: true, deliverAs: 'followUp' }),
        }),
      });
    }
    let busy = false,
      retryAfter = 0;
    const pump = async () => {
      if (busy || !live(false)) return;
      busy = true;
      try {
        for (const { session, config } of items.values()) {
          if (!live(false)) return;
          try {
            await session.tick();
          } catch {
            if (live(false) && !s.warned) {
              s.warned = true;
              ctx.ui?.notify?.('Work Item check pending or delivery uncertain. Inspect work_item list_local.', 'warning');
            }
          }
          if (config.mirror && mirrors.length === 1 && live(false) && Date.now() >= retryAfter)
            try {
              await session.sync();
              s.syncWarning = false;
            } catch {
              retryAfter = Date.now() + 60000;
              if (live(false) && !s.syncWarning) {
                s.syncWarning = true;
                ctx.ui?.notify?.('Work Items progress pending; central synchronization failed.', 'warning');
              }
            }
        }
      } finally {
        busy = false;
      }
    };
    s.pump = pump;
    s.timer = setInterval(pump, interval);
    s.timer.unref?.();
    void pump();
  });
  pi.on('session_shutdown', close);
  pi.registerCommand?.('work-item-retry', {
    description:
      'Retry an uncertain legacy create after verifying no item exists: /work-item-retry <progressId> [connection]',
    async handler(args, ctx) {
      const [id, connection] = args.trim().split(/\s+/);
      if (
        !id ||
        !ctx.hasUI ||
        !(await ctx.ui.confirm(
          'Retry Work Item creation?',
          'Only confirm after checking the dashboard for the original item.',
        ))
      )
        return;
      await select(ctx, connection).session.retryCreate(id);
      ctx.ui.notify('Progress reconciliation finished. Inspect work_item list_local.', 'info');
    },
  });
  pi.on('tool_result', async (event, ctx) => {
    if (
      !active ||
      event.toolName !== 'router_progress' ||
      event.isError ||
      event.input?.action === 'list' ||
      event.parentToolCallId
    )
      return;
    const record = event.details?.record;
    if (!record || record.ownerSession !== active.id) return;
    if (mirrors.length !== 1 || !record.tasks?.length || record.source !== 'main' || !record.goal) return;
    const item = select(ctx, mirrors[0].connection);
    item.session.progress(record);
    try {
      await item.session.sync();
      const link = item.session.list().progress.find((p) => p.id === record.id);
      if (link?.ref?.startsWith('task.') && !link.pending)
        return {
          content: [
            ...event.content,
            {
              type: 'text',
              text: `Central Work Item: ${link.ref}. Reuse it for work_item schedule. Return is not closure; complete only after verification.`,
            },
          ],
        };
      throw Error('Progress not yet linked');
    } catch {
      return {
        content: [
          ...event.content,
          { type: 'text', text: 'Progress saved locally. Central Work Item sync pending, not confirmed.' },
        ],
      };
    }
  });
  pi.registerTool({
    name: 'work_item',
    label: 'Work Items',
    description: `Central Work Items for this Pi session (${configs.map((c) => c.connection).join(', ')}). create, get, list, update, complete, schedule, cancel, list_local. Schedule one authorized delayed check with task ref, stable id, ISO at (timezone required), next. list_local shows durable wakes and router progress refs. A handoff is not completion.`,
    promptGuidelines: [
      'For delayed work use work_item schedule instead of polling or promising to wake. Use list_local to reuse the current progress task; never create a duplicate. Complete it only after verification. A wake is a check, not new authority.',
    ],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'get', 'list', 'update', 'complete', 'schedule', 'cancel', 'list_local'],
        },
        connection: str,
        task: str,
        title: str,
        description: str,
        id: str,
        at: str,
        next: str,
      },
      required: ['action'],
    },
    async execute(_id, args, _signal, _update, ctx) {
      const { session, config, invoke } = select(ctx, args.connection, args.task);
      const { action, task, title, description } = args;
      if (action === 'list_local') return ok(session.list());
      if (action === 'cancel') {
        if (!args.id) throw Error('Wake ID required');
        return ok(session.cancel(args.id));
      }
      if (action === 'schedule') {
        const row = await session.schedule(args);
        return ok({ id: row.id, task: row.ref, at: new Date(row.at).toISOString(), state: row.state });
      }
      if (['get', 'update', 'complete'].includes(action) && !task) throw Error('Exact Work Item ref required');
      if (action === 'list') return ok(await invoke(config, 'list_tasks', { completed: false, limit: 20 }));
      if (action === 'create') {
        if (!title?.trim()) throw Error('Title required');
        const caps = await invoke(config, 'describe_capabilities', {});
        if (!caps.account?.startsWith('agent:') || caps.connection !== config.connection)
          throw Error('Agent account unavailable');
        if (caps.actions?.some((a) => a.id === 'webui.sync_progress')) {
          const { createHash } = await import('node:crypto');
          const key = createHash('sha256')
            .update(JSON.stringify([ctx.sessionManager.getSessionId(), _id]))
            .digest('hex');
          return ok(
            await invoke(config, 'invoke_provider_action', {
              connection: config.connection,
              action: 'webui.sync_progress',
              arguments: { key, title, description: description ?? '', revision: 1 },
            }),
          );
        }
        // Old servers send a new chat for every self-assignment. Do not fork work.
        return ok(await invoke(config, 'create_task', { title, description }));
      }
      if (action === 'update') return ok(await invoke(config, 'update_task', { task, title, description }));
      if (action === 'get' || action === 'complete') return ok(await invoke(config, action + '_task', { task }));
      throw Error('Unknown Work Item action');
    },
  });
}
