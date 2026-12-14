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
  action(
    'board.ingest',
    'Controller: import linked work into the unassigned backlog without dispatch',
    s.obj({ items: list(s.obj({ url: s.str, title: short, description: s.long }, ['url', 'title'])) }, ['items']),
  ),
  action(
    'board.evidence',
    'Controller: report external project evidence, never automatic approval',
    s.obj(
      {
        id,
        url: s.str,
        sha: { type: 'string', pattern: '^[a-f0-9]{40,64}$' },
        state: { type: 'string', enum: ['open', 'closed', 'merged'] },
        ci: { type: 'string', enum: ['pending', 'success', 'failure', 'error', 'warning', 'unknown'] },
        review: { type: 'string', enum: ['approved', 'changes', 'missing'] },
        comments: { type: 'integer', minimum: 0 },
      },
      ['id', 'url', 'sha', 'state', 'ci', 'review', 'comments'],
    ),
  ),
  action('board.release', 'Operator recovery: park an orphaned blocked assignment and retain the evidence in history', s.obj({version,id,note:s.str},['version','id','note'])),
  action('board.lifecycle','Operator: archive, restore or permanently delete an archived project',s.obj({version,operation:{type:'string',enum:['archive','restore','delete']},confirm:s.str},['version','operation'])),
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
        budget: { type: 'integer', minimum: 0, maximum: 10000 }, // ignored legacy input
        remindMinutes: {type:'integer', minimum:0, maximum:10080},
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
    s.obj({ version, id, acknowledgeEvidence:id, lane: { type: 'string', enum: lanes }, note: s.str }, ['version', 'id', 'lane']),
  ),
];
const invalid = (message) => fail('invalid_input', message);
const denied = () => fail('forbidden', 'Project controller or operator required');
const defaults = { version: 0, workers: [], limit: 2, paused: true };
const keyOf = (t) => t.board?.key ?? t.id;
const user = (id) => `agent:${id}`;
const active = (t) => t.board && ['in_progress', 'review'].includes(t.nativeStatus);

export function projectBoard({ get, put, tx, listTasks, permissions, stamp, announce, removeProject }) {
  const permitted = (agent, project) => {
    const p = permissions({ kind: 'agent', id: agent }, project);
    return p.has('read') && p.has('write');
  };
  const tasks = (project) => listTasks().filter((t) => (t.project ?? 'default') === project);
  function config(project) {
    const {budget: ignored, ...cfg} = get('board',project) ?? defaults;
    return {remindMinutes:30,...cfg};
  }
  function save(project, cfg) {
    const {budget: ignored, ...settings}=cfg;
    put('board', project, { ...settings, version: cfg.version + 1 });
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
            evidence: t.evidence,
            instructions:
              'Read current evidence and internal.list_comments. Pass pendingEvidence as acknowledgeEvidence to board.move with a decision note. Resolve to ready or yield via blocked. Do not retry unchanged work.',
          },
        },
      };
    if (t.board.reminder) return {extra:{board:{...t.board,goal:cfg.goal,version:cfg.version,instructions:'Read board.read and check the listed cards. Resolve pending decisions or contact the responsible agent once. Never duplicate implementation or review. Record the outcome with internal.add_comment, then complete_task on this reminder.'}}};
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
              ? 'Check evidence and internal.list_comments independently. Accept with complete_task or use project board.move to ready with specific feedback. When accepting a supporting review, also resolve the parent review now using its existing evidence. Do not request another review of that review.'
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
    let capacity =
      cfg.limit -
      rows.filter(
        (t) =>
          !t.completed && t.nativeStatus !== 'review' && t.assignees.some((a) => cfg.workers.includes(a.slice(6))),
      ).length;
    for (const t of rows) {
      if (capacity <= 0) break;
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
      dispatched = true;
    }
    if (dispatched) save(project, cfg);
  }
  function move(principal, t, lane, note, acknowledgement) {
    const project = t.project,
      cfg = config(project);
    const human = principal.kind === 'operator',
      lead = principal.id === cfg.controller;
    const actor = human ? 'operator' : user(principal.id);
    const worker = t.nativeStatus === 'in_progress' && t.assignees.includes(actor);
    if (!human && !lead && !(worker && ['review', 'blocked'].includes(lane))) denied();
    const finishing=worker && lane==='review' || lead && lane==='done' && t.assignees.includes(actor);
    if (!human && ((cfg.paused && !finishing) || !permitted(principal.id, project))) denied();
    if (t.nativeStatus === 'blocked' && t.board.pendingEvidence) {
      if (!lead || !t.assignees.includes(actor) || lane==='done') invalid('Pending evidence requires controller review via board.move');
      if (acknowledgement !== t.board.pendingEvidence) return {...t, retained:true};
      if (!note?.trim()) invalid('Record the evidence decision');
      t = {...t, board:{...t.board,pendingEvidence:false}};
    }
    if (lane === t.nativeStatus) {
      if (lane === 'blocked' && (lead || human) && t.assignees.length && note?.trim()) {
        const released = store({ ...t, assignees: [] }, t, actor, note);
        save(project, cfg);
        return released;
      }
      return t;
    }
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
    if (!human && lane === 'ready' && t.board.lastReturn && note?.trim() === t.board.lastReturn && t.board.lastSubmission === t.board.assignment && t.board.lastReturnEvidence === t.evidence?.observedAt)
      invalid('Unchanged feedback already dispatched; provide new evidence');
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
    const board = { ...t.board, pendingEvidence:false, handoff:false };
    if (lane === 'review') board.reviewStart = t.comments.length;
    if (lane === 'ready') { board.lastSubmission=t.board.assignment; board.lastReturn = note?.trim(); board.lastReturnEvidence = t.evidence?.observedAt; }
    if (lane === 'done') {
      board.acceptedBy = actor;
      board.acceptedSha = t.evidence?.sha ?? null;
    } else {
      delete board.acceptedBy;
      delete board.acceptedSha;
    }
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
      if (operation === 'board.lifecycle') {
        if (!human || project==='default') denied();
        if (input.version!==cfg.version) invalid('Board changed; refresh before retrying');
        const record=get('project',project);
        if (input.operation==='delete') {
          if (!cfg.archived || input.confirm!==record.title) invalid('Archive first and confirm exact project name');
          removeProject(project,rows); return {deleted:true};
        }
        const archived=input.operation==='archive';
        if (archived!==Boolean(cfg.archived)) {
          put('project',project,{...record,archived});
          save(project,{...cfg,archived,paused:true});
        }
        return {archived};
      }
      if (cfg.archived && operation!=='board.read') invalid('Archived project is read only');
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
            evidence: t.evidence ?? null,
            source: t.source ?? null,
            sessions: human
              ? (t.sessions ?? []).map((session) => ({
                  ...session,
                  current: t.assignees.includes(user(session.agent)) && session.assignment === t.board?.assignment,
                }))
              : undefined,
          })),
        };
      if (operation === 'board.ingest' || operation === 'board.evidence') {
        if (!human && (principal.id !== cfg.controller || cfg.paused || !perms.has('write'))) denied();
        const link = (value) => {
          let u;
          try {
            u = new URL(value);
          } catch {
            invalid('Invalid source');
          }
          if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) invalid('Invalid source');
          return u.href;
        };
        if (operation === 'board.evidence') {
          const { id, ...snapshot } = input;
          const changed = recordEvidence(project, id, { ...snapshot, url: link(snapshot.url) }, actor);
          const task = get('task', id);
          return {
            changed,
            accepted:
              !cfg.paused && task.completed && task.board?.acceptedSha === snapshot.sha && !!task.board.acceptedBy &&
              snapshot.state === 'open' && snapshot.ci === 'success' && snapshot.review === 'approved',
          };
        }
        let imported = 0;
        for (const item of input.items) {
          const source = link(item.url);
          if (rows.some((t) => t.source === source || t.description?.split(/[\s·]+/).includes(source))) continue;
          const t = {
            id: randomUUID(),
            project,
            source,
            title: item.title,
            description: item.description ?? '',
            nativeStatus: 'open',
            completed: false,
            assignees: [],
            author: actor,
            comments: [],
            createdAt: stamp(),
            updatedAt: stamp(),
          };
          put('task', t.id, t);
          rows.push(t);
          imported++;
        }
        if (imported) save(project, cfg);
        return { imported };
      }
      if (input.version !== cfg.version) {
        // A stale caller may observe the new evidence, never apply a stale mutation.
        const owned = operation === 'board.move' && input.lane === 'blocked' && principal.id === cfg.controller &&
          rows.find(t => t.id === input.id && t.nativeStatus === 'blocked' && t.board?.pendingEvidence && t.assignees.includes(actor));
        if (owned && input.version < cfg.version && !cfg.paused && perms.has('write')) {
          return {version:cfg.version,retained:true,evidence:owned.evidence,instruction:'Concurrent update. No change applied. Assess the evidence and refresh before any transition.'};
        }
        invalid('Board changed; refresh before retrying');
      }
      if (operation === 'board.release') {
        if (!human) denied();
        const t = rows.find(row=>row.id===input.id && row.board && row.nativeStatus==='blocked');
        if (!t || !input.note.trim()) invalid('Select blocked work and record the recovery reason');
        store({...t,assignees:[],board:{...t.board,pendingEvidence:false}},t,actor,`Operator released assignment; evidence retained: ${input.note}`);
        save(project,cfg);
        return {version:cfg.version+1};
      }
      if (operation === 'board.move') {
        const t = rows.find((row) => row.id === input.id && row.board);
        if (!t) invalid('Not a managed project card');
        const moved = move(principal, t, input.lane, input.note, input.acknowledgeEvidence);
        return { version: config(project).version, ...(moved.retained ? { retained:true, evidence:moved.evidence, acknowledgeEvidence:moved.board.pendingEvidence, instruction:'Assess this evidence, then repeat board.move with acknowledgeEvidence and a decision note.' } : {}) };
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
            satisfied: c.after === undefined ? (prior?.board?.satisfied ?? []) : [],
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
  function recordEvidence(project, id, snapshot, actor = 'integration') {
    return tx(() => {
      const task = get('task', id);
      if (!task || (task.project ?? 'default') !== project) invalid('Wrong project binding');
      const old = task.evidence;
      if (old && old.url !== snapshot.url) invalid('Conflicting PR binding');
      if (old && Object.keys(snapshot).every((k) => old[k] === snapshot[k])) return false;
      const cfg = config(project);
      const evidence = { ...snapshot, observedAt: stamp() };
      const note = `${snapshot.url} @ ${snapshot.sha.slice(0, 12)} · ${snapshot.state} · CI: ${snapshot.ci} · Review: ${snapshot.review} · Comments: ${snapshot.comments}`;
      const next = {
        ...task,
        evidence,
        updatedAt: stamp(),
        comments: [...task.comments, { id: randomUUID(), text: note, author: actor, createdAt: stamp() }],
      };
      // Only a material change to blocked work can trigger a fresh controller turn.
      // Never wake on comments alone, bypass acceptance, or interrupt an active worker.
      const changed = !old || ['sha', 'state', 'ci', 'review'].some((k) => old[k] !== snapshot[k]);
      if (changed && task.board?.acceptedSha) next.board = { ...task.board, acceptedSha: null };
      if (changed && task.board && task.nativeStatus === 'blocked' && task.assignees.length) {
        next.board = {...task.board, pendingEvidence: randomUUID()};
      }
      if (
        changed &&
        task.board &&
        task.nativeStatus === 'blocked' &&
        task.assignees.length === 0 &&
        !cfg.paused &&
        permitted(cfg.controller, project) &&
        ['success', 'failure', 'error'].includes(snapshot.ci)
      ) {
        next.board = { ...task.board, assignment: randomUUID(), recoveries: (task.board.recoveries ?? 0) + 1 };
        next.assignees = [user(cfg.controller)];
        announce(next, []);
        save(project, cfg);
      } else save(project, cfg);
      put('task', id, next);
      return true;
    });
  }
  function supervise(project, now) {
    return tx(()=>{
      const cfg=config(project), interval=cfg.remindMinutes*60000;
      if(!interval || cfg.paused || cfg.archived || !cfg.controller || !permitted(cfg.controller,project) || !permissions({kind:'agent',id:cfg.controller},project).has('assign'))return;
      const rows=tasks(project), owner=user(cfg.controller);
      if(rows.some(t=>t.board?.reminder && !t.completed && t.assignees.includes(owner)))return;
      const prior=get('supervision',project)??{seen:{}};
      if(prior.at!==undefined && now-prior.at<interval)return;
      const done=new Set(rows.filter(t=>t.completed).map(keyOf));
      const due=rows.filter(t=>t.board && !t.board.reminder && ['blocked','in_progress','review','ready'].includes(t.nativeStatus) &&
        !(t.nativeStatus==='ready' && !t.board.after.every(k=>done.has(k))) && now-Date.parse(t.updatedAt)>=interval &&
        prior.seen[t.id]!==`${t.board.assignment}:${t.updatedAt}`);
      if(!due.length)return;
      // A single project reminder, never reassign or restart the workers being inspected.
      const reminder = rows.find(t=>t.board?.reminder);
      const id=reminder?.id??randomUUID();
      const keys=due.slice(0,40).map(t=>`${t.id} (${t.nativeStatus})`).join(', ');
      const description=`Projektprüfung: ${keys}. Lies board.read und die aktuellen Kommentare. Prüfe bestehende Aufträge und Ergebnisse, kläre offene Reviews und koordiniere die zuständigen Agenten. Keine Doppelstarts, keine Review-Kaskade. Bei unverändertem externem Hindernis genau eine konkrete Blockade dokumentieren. Ergebnis als internal.add_comment, dann complete_task für diese Erinnerung.`;
      store({id,project,title:'Projektprüfung · '+get('project',project).title.slice(0,100),description,author:'system',createdAt:reminder?.createdAt??stamp(),comments:reminder?.comments.slice(-8)??[],board:{key:id,planning:true,reminder:true,after:[]},nativeStatus:'in_progress',assignees:[owner]},reminder,'system',`Statusprüfung für ${due.length} Aufgaben`);
      const seen=Object.fromEntries(rows.filter(t=>prior.seen[t.id]).map(t=>[t.id,prior.seen[t.id]]));
      for(const task of due.slice(0,40))seen[task.id]=`${task.board.assignment}:${task.updatedAt}`;
      put('supervision',project,{seen,at:now});save(project,cfg);
    });
  }
  function handoffs() {
    return listTasks().flatMap(t => {
      if (!t.board?.pendingEvidence || t.nativeStatus !== 'blocked' || t.board.handedOff === t.board.pendingEvidence || !['success','failure','error'].includes(t.evidence?.ci)) return [];
      const cfg=config(t.project);
      if(cfg.paused || !t.assignees.includes(user(cfg.controller)))return [];
      const session=t.sessions?.find(s=>s.assignment===t.board.assignment && s.agent===cfg.controller);
      return session ? [{id:t.id,event:session.event,stream:session.stream,agent:session.agent,pending:t.board.pendingEvidence}] : [];
    });
  }
  function settled(receipt) {
    return tx(()=>{
      const current=handoffs().find(h=>h.id===receipt.id && h.event===receipt.event && h.stream===receipt.stream && h.agent===receipt.agent && h.pending===receipt.pending);
      if(!current)return false;
      const t=get('task',current.id), cfg=config(t.project);
      if(!permitted(current.agent,t.project))return false;
      const next={...t,board:{...t.board,assignment:randomUUID(),handoff:true,handedOff:t.board.pendingEvidence,recoveries:(t.board.recoveries??0)+1}};
      put('task',t.id,next);announce(next,[]);save(t.project,cfg);return true;
    });
  }
  return { run, move, context, reconcile, config, recordEvidence, handoffs, settled, supervise };
}
