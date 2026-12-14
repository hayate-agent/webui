// One scoped, synchronous transaction per change, including the assignment outbox.
import { randomUUID } from 'node:crypto';
import { action, fail, schema as s } from './contract.mjs';

const short = { type: 'string', minLength: 1, maxLength: 180 };
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' };
const list = (items) => ({ type: 'array', items, maxItems: 100 });
const version = { type: 'integer', minimum: 0 };
const card = s.obj(
  { key: short, title: short, description: s.long, worker: id, after: list(short), existing: id },
  ['key'],
);
const lanes = ['backlog', 'ready', 'in_progress', 'review', 'done', 'rejected', 'blocked'];
export const boardActions = [
  action('board.read', 'Read project goal, team, cards, dependencies and versions', s.obj({})),
  action(
    'board.configure',
    'Operator: set goal, controller, eligible workers and parallelism. Does not launch existing tasks.',
    s.obj(
      {
        version,
        goal: s.str,
        controller: id,
        workers: list(id),
        limit: { type: 'integer', minimum: 1, maximum: 32 },
        budget: { type: 'integer', minimum: 0, maximum: 10000 },
        paused: { type: 'boolean' },
      },
      ['version', 'goal', 'controller', 'workers', 'limit', 'paused'],
    ),
  ),
  action(
    'board.delegate',
    'Operator: wake controller once to plan the existing backlog or a new objective',
    s.obj({ version, brief: s.str }, ['version', 'brief']),
  ),
  action(
    'board.plan',
    'Controller/operator: atomically create or adopt existing task IDs, with stable keys, optional worker IDs and prerequisite keys. Dispatch ready cards.',
    s.obj({ version, cards: list(card) }, ['version', 'cards']),
  ),
  action(
    'board.move',
    'Transition a managed card; worker submits evidence for review, controller accepts or returns with feedback. Operator can override.',
    s.obj({ version, id, lane: { type: 'string', enum: lanes }, note: s.str }, ['version', 'id', 'lane']),
  ),
];
const invalid = (message) => fail('invalid_input', message);
const denied = () => fail('forbidden', 'Project controller or operator required');
const defaults = { version: 0, workers: [], limit: 2, budget: 50, paused: true };
const keyOf = (t) => t.board?.key ?? t.id;
const user = (id) => `agent:${id}`;
const active = (t) => t.board && ['in_progress', 'review'].includes(t.nativeStatus);

export function projectBoard({ get, put, tx, listTasks, permissions, stamp, announce }) {
  const permitted = (agent, project) => {
    const p = permissions({ kind: 'agent', id: agent }, project);
    return p.has('read') && p.has('write');
  };
  const tasks = (project) => listTasks().filter((t) => (t.project ?? 'default') === project);
  const config = (project) => get('board', project) ?? defaults;
  function save(project, cfg) {
    put('board', project, { ...cfg, version: cfg.version + 1 });
  }
  function context(t) {
    if (!t.board) return {};
    const cfg = config(t.project);
    if (t.nativeStatus === 'blocked')
      return {
        extra: {
          board: {
            ...t.board,
            goal: cfg.goal,
            version: cfg.version,
            instructions:
              'Read internal.list_comments. Resolve the blocker via board.move to ready with new evidence or leave blocked for the operator. Do not retry unchanged work.',
          },
        },
      };
    if (t.board.planning)
      return {
        extra: {
          board: {
            ...t.board,
            goal: cfg.goal,
            version: cfg.version,
            instructions:
              'You are project controller. Read board.read, use board.plan with stable keys for new and existing cards, then complete this planning request. Do not assign yourself implementation.',
          },
        },
      };
    return {
      extra: {
        board: {
          ...t.board,
          version: cfg.version,
          goal: cfg.goal,
          controller: cfg.controller,
          role: t.nativeStatus === 'review' ? 'controller' : 'implementer',
          instructions:
            t.nativeStatus === 'review'
              ? 'Check evidence and internal.list_comments independently. Accept with complete_task or use project board.move to ready with feedback. Use board.read and board.plan for follow-up tasks.'
              : 'Implement within the project goal. Post evidence using internal.add_comment, then complete_task submits for initial review, not final acceptance.',
        },
      },
    };
  }
  function store(t, old, actor, note) {
    const at = stamp();
    const next = {
      ...t,
      board: { ...t.board, assignment: old && !old.board && old.assignees.length ? undefined : randomUUID() },
      updatedAt: at,
      completed: t.nativeStatus === 'done',
      completedAt: t.nativeStatus === 'done' ? at : null,
      comments: note
        ? [...t.comments, { id: randomUUID(), text: note, author: actor, createdAt: at }]
        : t.comments,
    };
    put('task', t.id, next);
    announce(next, old?.assignees);
    return next;
  }
  function reconcile(project) {
    const cfg = config(project);
    if (
      cfg.paused ||
      !cfg.controller ||
      !permitted(cfg.controller, project) ||
      !permissions({ kind: 'agent', id: cfg.controller }, project).has('assign')
    )
      return;
    const rows = tasks(project);
    const done = new Set(rows.filter((t) => t.completed).map(keyOf));
    let dispatched = false;
    const busy = new Set(rows.filter((t) => !t.completed).flatMap((t) => t.assignees));
    let budget = cfg.budget;
    let capacity =
      cfg.limit -
      rows.filter(
        (t) =>
          !t.completed && t.nativeStatus !== 'review' && t.assignees.some((a) => cfg.workers.includes(a.slice(6))),
      ).length;
    for (const t of rows) {
      if (capacity <= 0 || budget <= 0) break;
      if (!t.board || t.nativeStatus !== 'ready' || !t.board.after.every((k) => done.has(k))) continue;
      const worker = cfg.workers.find(
        (a) => (!t.board.worker || a === t.board.worker) && !busy.has(user(a)) && permitted(a, project),
      );
      if (!worker) continue;
      const assignees = [user(worker)];
      store(
        {
          ...t,
          nativeStatus: 'in_progress',
          assignees,
          board: { ...t.board, implementer: worker, commentStart: t.comments.length },
        },
        t,
        'system',
        `Assigned to ${worker}`,
      );
      busy.add(user(worker));
      capacity--;
      budget--;
      dispatched = true;
    }
    if (dispatched) save(project, { ...cfg, budget });
  }
  function move(principal, t, lane, note) {
    const project = t.project,
      cfg = config(project);
    const human = principal.kind === 'operator',
      lead = principal.id === cfg.controller;
    const actor = human ? 'operator' : user(principal.id);
    const worker = t.nativeStatus === 'in_progress' && t.assignees.includes(actor);
    if (!human && !lead && !(worker && ['review', 'blocked'].includes(lane))) denied();
    if (!human && (cfg.paused || !permitted(principal.id, project))) denied();
    if (lane === t.nativeStatus) return t;
    // A controller cannot release an implementer's assignment while it is still running.
    // Planning requests are assigned to the controller itself and retain their close/reject flow.
    if (!human && lead && !worker && t.nativeStatus === 'in_progress' && !t.board.planning)
      invalid('Active work must be submitted or blocked by its worker');
    if (!human && lane === 'review' && !worker) denied();
    if (lane === 'blocked' && !note?.trim()) invalid('Describe the blocker');
    if (!human && !lead && lane === 'blocked' && !worker) denied();
    if (
      !human &&
      lead &&
      lane === 'done' &&
      !note?.trim() &&
      !t.comments.slice(t.board.reviewStart ?? 0).some((c) => c.author === actor && c.text.trim())
    )
      invalid('Record review evidence before acceptance');
    if (!human && lane === 'ready' && (t.board.returns ?? 0) >= 2)
      invalid('Repeated returns require operator intervention');
    if (t.board.planning && !['done', 'rejected'].includes(lane))
      invalid('Planning can only be closed or rejected');
    if (
      !human &&
      lane === 'done' &&
      (!lead || (!t.board.planning && t.nativeStatus !== 'review') || t.board.implementer === principal.id)
    )
      denied();
    if (!human && ['done', 'rejected'].includes(t.nativeStatus)) denied();
    if (lane === 'in_progress') invalid('Move to ready to dispatch');
    if (lane === 'review' && t.nativeStatus !== 'in_progress') invalid('Only active work can be submitted');
    if (
      lane === 'review' &&
      !human &&
      !note?.trim() &&
      !t.comments.slice(t.board.commentStart ?? 0).some((c) => c.author === actor && c.text.trim())
    )
      invalid('Comment with evidence before submitting');
    if (!human && lead && ['ready', 'rejected'].includes(lane) && !note?.trim()) invalid('Feedback required');
    const assignees = lane === 'review' || (lane === 'blocked' && worker) ? [user(cfg.controller)] : [];
    const board = { ...t.board };
    if (lane === 'review') board.reviewStart = t.comments.length;
    if (lane === 'ready') board.returns = human ? 0 : (board.returns ?? 0) + 1;
    if (lane === 'done') board.acceptedBy = actor;
    else delete board.acceptedBy;
    store(
      { ...t, board, nativeStatus: lane, assignees },
      t,
      actor,
      `${t.nativeStatus} → ${lane}${note ? ': ' + note : ''}`,
    );
    if (lane === 'done') {
      for (const dep of tasks(project)) {
        if (!dep.board?.after?.includes(t.board.key)) continue;
        put('task', dep.id, {
          ...dep,
          board: {
            ...dep.board,
            after: dep.board.after.filter((key) => key !== t.board.key),
            satisfied: [...new Set([...(dep.board.satisfied ?? []), t.board.key])],
          },
        });
      }
    } else if (t.completed) {
      for (const dep of tasks(project)) {
        if (!dep.board?.satisfied?.includes(t.board.key)) continue;
        put('task', dep.id, {
          ...dep,
          board: {
            ...dep.board,
            after: [...new Set([...dep.board.after, t.board.key])],
            satisfied: dep.board.satisfied.filter((key) => key !== t.board.key),
          },
        });
      }
    }
    save(project, cfg);
    reconcile(project, cfg);
    return get('task', t.id);
  }
  function run(principal, project, operation, input) {
    return tx(() => {
      if (!get('project', project)) fail('not_found', 'Project not found');
      const perms = permissions(principal, project);
      if (!perms.has('read')) denied();
      const cfg = config(project),
        rows = tasks(project);
      const human = principal.kind === 'operator',
        actor = human ? 'operator' : user(principal.id);
      if (operation === 'board.read')
        return {
          ...cfg,
          cards: rows.map((t) => ({
            id: t.id,
            key: keyOf(t),
            title: t.title,
            description: t.description,
            lane: t.board
              ? t.nativeStatus
              : t.completed
                ? 'done'
                : t.assignees.length || t.nativeStatus === 'in_progress'
                  ? 'in_progress'
                  : 'backlog',
            managed: !!t.board,
            ...t.board,
            assignees: t.assignees,
            comments: t.comments,
          })),
        };
      if (input.version !== cfg.version) invalid('Board changed; refresh before retrying');
      if (operation === 'board.move') {
        const t = rows.find((row) => row.id === input.id && row.board);
        if (!t) invalid('Not a managed project card');
        move(principal, t, input.lane, input.note);
        return { version: config(project).version };
      }
      if (operation === 'board.configure') {
        if (!human) denied();
        if (
          !input.goal.trim() ||
          !input.workers.length ||
          input.workers.includes(input.controller) ||
          new Set(input.workers).size !== input.workers.length
        )
          invalid('Choose a separate controller and team');
        if (!input.paused && !permissions({ kind: 'agent', id: input.controller }, project).has('assign'))
          invalid('Controller requires project assignment access');
        if (!input.paused && [input.controller, ...input.workers].some((a) => !permitted(a, project)))
          invalid('Team requires project read/write access');
        if (input.controller !== cfg.controller && rows.some((t) => active(t) || (t.board && t.assignees.length)))
          invalid('Finish or return active cards before changing controller');
        if (
          rows.some(
            (t) =>
              t.board &&
              [t.board.worker, t.board.implementer].some((a) => a && !input.workers.includes(a)) &&
              !['done', 'rejected'].includes(t.nativeStatus),
          )
        )
          invalid('Worker still owns a card');
        const next = { ...cfg, ...input };
        save(project, next);
        reconcile(project, next);
        return { version: config(project).version };
      }
      if (
        !cfg.controller ||
        (!human && (principal.id !== cfg.controller || !perms.has('assign') || !perms.has('write') || cfg.paused))
      )
        denied();
      if (operation === 'board.delegate') {
        if (
          !human ||
          cfg.paused ||
          !permitted(cfg.controller, project) ||
          !permissions({ kind: 'agent', id: cfg.controller }, project).has('assign')
        )
          denied();
        if (rows.some((t) => t.board?.planning && active(t))) invalid('Planning already active');
        const id = randomUUID();
        store(
          {
            id,
            project,
            title: 'Project planning · ' + input.brief.slice(0, 100),
            author: actor,
            createdAt: stamp(),
            comments: [],
            board: { key: id, planning: true, after: [] },
            nativeStatus: 'in_progress',
            assignees: [user(cfg.controller)],
            description: `${input.brief}\nGoal: ${cfg.goal}\nUse project board.read and board.plan. Adopt existing open tasks by existing ID, create missing cards and dependencies. Keep active assignments intact. Record the plan and close this planning request.`,
          },
          null,
          actor,
          'Planning delegated',
        );
        save(project, cfg);
        return { version: cfg.version + 1 };
      }
      if (!input.cards.length) invalid('Empty plan');
      const byKey = new Map(rows.map((t) => [keyOf(t), t]));
      const changed = new Set();
      for (const c of input.cards) {
        const prior = c.existing && rows.find((t) => t.id === c.existing);
        if (c.existing && !prior) invalid('Unknown project task');
        if (
          !c.key.trim() ||
          (byKey.has(c.key) && byKey.get(c.key) !== prior) ||
          (!prior && rows.some((t) => t.board?.satisfied?.includes(c.key)))
        )
          invalid('Duplicate or empty card key');
        if (
          prior &&
          (prior.completed ||
            active(prior) ||
            changed.has(prior.id) ||
            prior.board?.planning ||
            (prior.board && (keyOf(prior) !== c.key || prior.nativeStatus === 'rejected')))
        )
          invalid('Cannot adopt active managed, duplicate or completed work');
        const assigned = prior?.assignees[0]?.slice(6);
        if (
          prior?.assignees.length &&
          (prior.assignees.length !== 1 ||
            !cfg.workers.includes(assigned) ||
            (c.worker && c.worker !== assigned) ||
            c.after?.length)
        )
          invalid('Existing assignment must be one eligible worker with no new prerequisites');
        if (prior && !prior.board && prior.nativeStatus === 'in_progress' && !assigned)
          invalid('Unassigned active task must be resolved first');
        if (prior?.board && !human && prior.nativeStatus !== 'ready') denied();
        if (prior?.board && prior.nativeStatus === 'blocked' && prior.assignees.length)
          invalid('Use board.move to resolve a blocker');
        if (!prior && !c.title?.trim()) invalid('New task requires a title');
        if (c.worker && !cfg.workers.includes(c.worker)) invalid('Worker outside team');
        const t = prior ?? {
          id: randomUUID(),
          project,
          title: c.title,
          description: c.description ?? '',
          author: actor,
          comments: [],
          createdAt: stamp(),
          assignees: [],
        };
        if (prior) byKey.delete(keyOf(prior));
        const next = {
          ...t,
          project,
          nativeStatus: assigned ? 'in_progress' : 'ready',
          board: {
            ...prior?.board,
            key: c.key,
            after: c.after ?? prior?.board?.after ?? [],
            worker: c.worker ?? assigned ?? prior?.board?.worker ?? null,
            ...(assigned ? { implementer: assigned } : {}),
          },
        };
        byKey.set(c.key, next);
        changed.add(next.id);
      }
      const visited = new Set(),
        path = new Set();
      function visit(key) {
        if (visited.has(key)) return;
        if (path.has(key)) invalid('Cyclic dependencies');
        const t = byKey.get(key);
        if (!t || (!t.board && !t.completed)) invalid('Dependency must be managed or complete');
        path.add(key);
        for (const dep of [...(t.board?.after ?? []), ...(t.board?.satisfied ?? []).filter((k) => byKey.has(k))])
          visit(dep);
        path.delete(key);
        visited.add(key);
      }
      for (const [key, t] of byKey) if (t.board && !t.completed && t.nativeStatus !== 'rejected') visit(key);
      for (const t of byKey.values())
        if (changed.has(t.id)) {
          const complete = t.board.after.filter((k) => byKey.get(k).completed);
          // Replanning a waiting card must not erase the edges restored on reopen.
          t.board.satisfied = [...new Set([...(t.board.satisfied ?? []), ...complete])];
          t.board.after = t.board.after.filter((k) => !byKey.get(k).completed);
          store(
            t,
            rows.find((r) => r.id === t.id),
            actor,
            `Plan → ${t.nativeStatus}`,
          );
        }
      save(project, cfg);
      reconcile(project, cfg);
      return { version: config(project).version, planned: changed.size };
    });
  }
  return { run, move, context, reconcile, config };
}
