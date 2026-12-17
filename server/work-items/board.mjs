// One scoped, synchronous transaction per change, including the assignment outbox.
import { delivery, heads, receipts, reviewFields, requiresVerification, sameHeads, validateHeads, verified } from './review-policy.mjs';
import { bottlenecks, reviewOptions, reviewWait } from './disposition.mjs';
import { schedule, gates } from './scheduler.mjs';
import { currentSession, observedState, staleCards, nextInspection, progressAt, revision, inspectionClaims, unresolvedTerminal, retryInspection } from './watchdog.mjs';
import { randomUUID } from 'node:crypto';
import { action, fail, schema as s } from './contract.mjs';

const short = { type: 'string', minLength: 1, maxLength: 180 };
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' };
const list = (items) => ({ type: 'array', items, maxItems: 100 });
const version = { type: 'integer', minimum: 0 };
const slots = {type:'integer', minimum:1, maximum:32};
const dependency = s.obj({key:short, type:{type:'string',enum:['hard','interface','integration','approval']}}, ['key','type']);
const card = s.obj(
  { key: short, title: short, description: s.long, worker: id, after: list(short), dependencies: list(dependency), workspace:id, preparation:{type:'boolean'}, existing: id },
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
  action('board.delivery','Operator: bind the complete ordered PR head set, primary first. Requires formal technical review.',
    s.obj({version,id,heads},['version','id','heads'])),
  action('board.verify_review','Operator: attest official independent approvals, account, CI and exact current heads after external verification.',
    s.obj({version,id,receipts,note:s.str},['version','id','receipts','note'])),
  action('board.request_review', 'Controller: omit reviewer to queue independent review of these exact heads until a suitable technical account has capacity. Specify reviewer for immediate assignment.',
    s.obj({ version, id, reviewer: id, note: s.str }, ['version','id','note'])),
  action('board.cancel_review_queue','Cancel only an unassigned review request with reason.',s.obj({version,id,note:s.str},['version','id','note'])),
  action('board.review_result', 'Assigned reviewer: report verdict and evidence for the requested SHA; return to controller.',
    s.obj({ version, id, sha: {type:'string',pattern:'^[a-f0-9]{40,64}$'}, verdict: {type:'string',enum:['approved','changes','blocked']}, reason:{type:'string',enum:['role_conflict','identity_mismatch','superseded','unavailable']}, receipts, note: s.str }, ['version','id','sha','verdict','note'])),
  action('board.capacity', 'Operator: set implementation and peer review slots per worker across this WebUI. Additional concurrent implementations require distinct workspace IDs.',
    s.obj({version, agent:id, ...reviewFields, implementation:slots, review:slots}, ['version','agent','implementation','review'])),
  action('board.decision','Resolve a terminal signal by exact assignment and event. Controller: internal checks use follow_up then investigate. Only permission, approval or product decisions use escalate with category and concise question. Operator: answer by alert ID. Assigned worker: attest an active child with evidence. Operator: park only after checking no active children or writers.',
    s.obj({version,id,assignment:id,event:{type:'integer',minimum:1},outcome:{type:'string',enum:['investigate','escalate','answer','active_child','park']},category:{type:'string',enum:['permission','approval','product']},question:short,alertId:id,note:s.str},['version','id','assignment','event','outcome','note'])),
  action('board.follow_up', 'Controller: set accountable owner, next evidence and one inspection deadline in minutes on open work. Not a restart.',
    s.obj({version,id,owner:short,note:s.str,minutes:{type:'integer',minimum:1,maximum:10080}}, ['version','id','owner','note','minutes'])),
  action('board.contract', 'Controller/operator: publish verified interface evidence for one prerequisite. Releases interface-dependent preparation, not acceptance.',
    s.obj({version,id,note:s.str}, ['version','id','note'])),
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

export function projectBoard({ get, put, tx, listTasks, permissions, configuredPermissions=permissions, stamp, announce, removeProject }) {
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
  const capacity = agent => get('worker-capacity',agent) ?? {implementation:1, review:1};
  function inspect(project, cfg, rows) {
    return schedule({project, cfg, rows, all:listTasks(), permitted, capacity});
  }
  function dependencies(t) {
    const byKey = new Map(tasks(t.project).map(row => [keyOf(row), row]));
    return gates(t, byKey);
  }
  // Re-evaluate only waiting boards after a slot is freed. Each reconcile checks
  // its own ACL and sees reservations already made in this storage transaction.
  function refill(project) {
    const waiting = listTasks().filter(t=>t.board && (t.nativeStatus==='ready'||t.board.reviewQueue))
      .sort((a,b)=>a.updatedAt.localeCompare(b.updatedAt));
    for (const id of new Set([...waiting.map(t=>t.project),project])) reconcile(id);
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
    if (t.board.peer?.pending) return {extra:{board:{...t.board, goal:cfg.goal, version:cfg.version,
      role:'reviewer', evidence:t.evidence, instructions:'Review all peer.heads independently. Confirm authenticated account against peer.account before effects. For formal approval provide receipts [{url,sha,login,reviewId}] in order. If unsuitable report blocked with reason role_conflict or identity_mismatch. Report board.review_result with evidence, verdict and requested SHA. If superseded, report blocked. Never implement, merge or accept this card.'}}};
    if (t.board.reminder) return {extra:{board:{...t.board,goal:cfg.goal,version:cfg.version,instructions:'Read board.read scheduling, waits and the listed cards. Use board.plan to split independent work into stable keys when capacity is idle. Publish verified interface evidence with board.contract. Never weaken a prerequisite. For internal status, evidence, child or capacity checks use board.follow_up then board.decision investigate. Only external permission, approval or product decisions warrant escalate with category and concise German question. Never assume a settled stream stopped its children. board.follow_up schedules checks only. Escalate unresolved authority gaps to the operator. Never duplicate implementation or review. Record the outcome with internal.add_comment, then complete_task on this reminder.'}}};
    if (t.board.planning)
      return {
        extra: {
          board: {
            ...t.board,
            goal: cfg.goal,
            version: cfg.version,
            instructions:
              'You are project controller. Read board.read, inspect scheduling and use board.plan with stable keys, distinct workspace IDs and typed dependencies (hard, interface, integration, approval) for new and existing cards, then complete this planning request. Do not assign yourself implementation.',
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
          waits: dependencies(t),
          role: t.nativeStatus === 'review' ? 'controller' : 'implementer',
          instructions:
            t.nativeStatus === 'review'
              ? 'Check evidence and internal.list_comments independently. For a required peer review use board.request_review with id, version and note; omit reviewer for automatic selection and durable capacity wait on the PR bound via board.evidence, never just mention a reviewer. Check peer verdict before acceptance. Accept with complete_task or use project board.move to ready with specific feedback. When accepting a supporting review, also resolve the parent review now using its existing evidence. Do not request another review of that review.'
              : 'Read board.read for interface evidence and waits. Respect the assigned workspace; use a separate isolated checkout for this assignment, never share a writable checkout. If unavailable, block with reason. Prepare only while integration is gated. Post evidence then complete_task submits for review, not acceptance.',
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
    next.board.progressAt = at;
    delete next.board.reviewQueue;
    delete next.board.execution;
    delete next.board.terminal;
    delete next.board.followUp;
    delete next.board.needsOperator;
    delete next.board.alert;
    put('task', t.id, next);
    announce(next, old?.assignees);
    return next;
  }
  function assignReview(t,slot,note,actor){
    const peer={pending:true, reviewer:slot.agent, heads:delivery(t), account:slot.account, sha:t.evidence.sha, url:t.evidence.url, request:note};
    store({...t,assignees:[user(slot.agent)],board:{...t.board,...(slot.account?{formalReview:true}:{}),peer,reviewStart:t.comments.length}},t,actor,
      'Peer review '+peer.url+' @ '+peer.sha+' · requested: '+note);
  }
  function reconcile(project) {
    const cfg = config(project);
    if(cfg.paused || cfg.archived || !cfg.controller)return;
    const rights=configuredPermissions({kind:'agent',id:cfg.controller},project);
    if(!['read','write','assign'].every(permission=>rights.has(permission)))return;
    const rows = tasks(project);
    let dispatched = false;
    const { decisions,workers,byKey } = inspect(project,cfg,rows);
    for(const t of rows.filter(t=>t.board?.reviewQueue && t.nativeStatus==='review').sort((a,b)=>a.board.reviewQueue.at.localeCompare(b.board.reviewQueue.at)||a.id.localeCompare(b.id))){
      const q=t.board.reviewQueue;
      if(q.assignment!==t.board.assignment || q.controller!==cfg.controller || !t.assignees.includes(user(cfg.controller)) ||
         t.board.terminal || t.board.needsOperator || reviewWait(t,gates(t,byKey)) || t.evidence.ci!=='success')continue;
      const candidate=reviewOptions(t,cfg,workers,capacity(t.board.implementer)?.account,true).find(w=>!w.reason);
      if(!candidate)continue;
      const slot=workers.find(w=>w.agent===candidate.agent);
      assignReview(t,slot,q.note,'system');
      slot.reviewing++;
      dispatched=true;
    }
    for (const t of rows) {
      if (!t.board?.awaitingIntegration || t.nativeStatus !== 'ready') continue;
      const waits = decisions.get(t.id).waits;
      if (waits.start.length || waits.integration.length) continue;
      const board = {...t.board, reviewStart:t.comments.length};
      delete board.awaitingIntegration;
      store({...t, board, nativeStatus:'review', assignees:[user(cfg.controller)]}, t, 'system', 'Integration prerequisites satisfied; verify prepared work');
      dispatched = true;
    }
    for (const t of rows) {
      const worker = decisions.get(t.id)?.worker;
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
    if (t.board.reminder && (t.board.superseded || t.completed)) invalid('Inspection attempt already closed');
    if (!human && !lead && !(worker && ['review', 'blocked'].includes(lane))) denied();
    if (t.board.terminal?.childHold && !worker && lane!==t.nativeStatus) invalid('Active child: require worker handoff');
    if (!human && t.board.peer?.pending) invalid('Await board.review_result before changing the card');
    if (lane==='done' && requiresVerification(t) && (!verified(t,capacity) || t.evidence?.ci!=='success' || t.evidence.review!=='approved' || t.evidence.state!=='open'))
      invalid('Operator verification of all current review heads required');
    if (!human && lane === 'done' && t.board.peer &&
        (t.board.peer.verdict !== 'approved' || t.board.peer.sha !== t.evidence?.sha || t.board.peer.url !== t.evidence?.url || t.evidence.state !== 'open' || t.evidence.review === 'changes'))
      invalid('An independent approval for the current PR head is required');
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
    if(!human && t.board.reviewQueue)invalid('Await queued review or cancel it first');
    // A controller cannot release an implementer's assignment while it is still running.
    // Planning requests are assigned to the controller itself and retain their close/reject flow.
    if (!human && lead && !worker && t.nativeStatus === 'in_progress' && !t.board.planning)
      invalid('Active work must be submitted or blocked by its worker');
    const resubmit = t.nativeStatus==='blocked' && (human || (lead && t.assignees.includes(actor))) && note?.trim() && !t.board.planning && !!t.board.implementer;
    if (!human && lane === 'review' && !worker && !resubmit) denied();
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
    if (t.board.reminder && ['done','rejected'].includes(lane)) {
      const rows=tasks(project);
      for (const claim of inspectionClaims(t,rows)) {
        const current=rows.find(row=>row.id===claim.id);
        if (current?.board && revision(current)===claim.revision && unresolvedTerminal(current) && observedState(current,Date.parse(stamp()))!=='running')
          invalid('Unresolved terminal assignment: '+current.board.key+'. Require a transition, active child attestation or board.decision escalate; follow_up alone is not delivery.');
      }
    }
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
    if (lane === 'review' && t.nativeStatus !== 'in_progress' && !resubmit) invalid('Only active work can be submitted');
    if (
      lane === 'review' &&
      !human &&
      !note?.trim() &&
      !t.comments.slice(t.board.commentStart ?? 0).some((c) => c.author === actor && c.text.trim())
    )
      invalid('Comment with evidence before submitting');
    if (!human && lead && ['ready', 'rejected'].includes(lane) && !note?.trim()) invalid('Feedback required');
    const waits = dependencies(t);
    if (lane === 'done' && waits.acceptance.length) invalid('Prerequisites still open: ' + waits.acceptance.join(', '));
    const prepared = lane === 'review' && (waits.start.length > 0 || waits.integration.length > 0);
    const assignees = lane === 'review' || (lane === 'blocked' && worker) ? [user(cfg.controller)] : [];
    const board = { ...t.board, pendingEvidence:false, handoff:false };
    delete board.awaitingIntegration;
    if (lane === 'review') board.reviewStart = t.comments.length;
    if (prepared) board.awaitingIntegration = true;
    if (['rejected','backlog','ready'].includes(lane) || t.completed) delete board.contract;
    delete board.needsOperator;
    if (lane!=='done' && board.peer) {
      board.peer={...board.peer};
      delete board.peer.verifiedBy;
      delete board.peer.verifiedAt;
    }
    if (human && board.peer?.pending) delete board.peer;
    if (lane === 'ready' && t.nativeStatus === 'review' && t.board.implementer) {
      board.worker = t.board.implementer;
      if (board.peer) board.peer = {...board.peer, verdict:'changes',correctionRequested:true};
    }
    if (lane === 'ready') { board.lastSubmission=t.board.assignment; board.lastReturn = note?.trim(); board.lastReturnEvidence = t.evidence?.observedAt; }
    if (lane === 'done') {
      board.acceptedBy = actor;
      board.acceptedSha = t.evidence?.sha ?? null;
    } else {
      delete board.acceptedBy;
      delete board.acceptedSha;
    }
    store(
      { ...t, board, nativeStatus: prepared ? 'ready' : lane, assignees: prepared ? [] : assignees },
      t,
      actor,
      `${t.nativeStatus} → ${prepared ? 'ready (waiting for integration)' : lane}${note ? ': ' + note : ''}`,
    );
    if (lane === 'done') {
      for (const dep of tasks(project)) {
        if (!dep.board?.after?.includes(t.board.key)) continue;
        const reviewReady = dep.nativeStatus === 'review' && !dep.board.peer?.pending && dep.board.after.length === 1 && !dep.board.followUp && !cfg.paused;
        put('task', dep.id, {
          ...dep,
          board: {
            ...dep.board,
            ...(reviewReady ? {followUp:{automatic:true,at:Date.parse(stamp()),owner:cfg.controller,evidence:'Final prerequisite accepted. Check existing review before deciding.'}} : {}),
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
            ...(dep.board.followUp?.automatic ? {followUp:null} : {}),
            after: [...new Set([...dep.board.after, t.board.key])],
            satisfied: dep.board.satisfied.filter((key) => key !== t.board.key),
          },
        });
      }
    }
    save(project, cfg);
    refill(project);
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
      if (operation === 'board.read') {
        const plan = inspect(project,cfg,rows);
        return {
          ...cfg,
          scheduling: human || principal.id === cfg.controller ? {free:plan.free, workers:plan.workers,
            runnable:[...plan.decisions.values()].filter(d=>d.worker).length,bottlenecks:bottlenecks(plan)} : undefined,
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
            waits: t.board ? gates(t, plan.byKey) : undefined,
            waitingReason: human || principal.id === cfg.controller ? plan.decisions.get(t.id)?.reason : undefined,
            ...t.board,
            ...(t.board && active(t)?{executionState:observedState(t,Date.parse(stamp()))}:{}),
            ...(t.board && t.nativeStatus==='review' && (human || principal.id===cfg.controller) ? {
              reviewDisposition:{wait:reviewWait(t,gates(t,plan.byKey)) ?? (t.evidence.ci!=='success'?'ci':null),
                candidates:reviewOptions(t,cfg,plan.workers,capacity(t.board.implementer)?.account,true)}
            }:{}),
            ...(requiresVerification(t) ? {reviewVerified:verified(t,capacity)} : {}),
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
      }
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
              !cfg.paused && task.completed && (!requiresVerification(task) || verified(task,capacity)) && task.board?.acceptedSha === snapshot.sha && !!task.board.acceptedBy &&
              !dependencies(task).acceptance.length &&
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
      if (operation === 'board.capacity') {
        if (!human || !cfg.workers.includes(input.agent)) denied();
        const {agent,version:ignored,...limits}=input;
        put('worker-capacity', agent, {...capacity(agent),...limits});
        save(project,cfg);
        refill(project);
        return {version:config(project).version};
      }
      if (operation === 'board.delivery' || operation === 'board.verify_review') {
        if (!human || cfg.paused) denied();
        const t=rows.find(t=>t.id===input.id && t.board && t.nativeStatus==='review');
        if (!t || t.board.peer?.pending || t.evidence?.state!=='open') invalid('Expected idle review with open primary PR');
        const board={...t.board};
        if (operation==='board.delivery') {
          validateHeads(input.heads);
          if (!sameHeads(input.heads.slice(0,1),delivery(t).slice(0,1))) invalid('Primary PR changed');
          if (board.formalReview && sameHeads(input.heads,delivery(t))) return {version:cfg.version};
          board.formalReview=true;
          board.additionalHeads=input.heads.slice(1);
          delete board.reviewQueue;
          delete board.peer;
        } else {
          const peer=board.peer;
          if (!input.note.trim() || peer?.verdict!=='approved' || !peer.account || !sameHeads(delivery(t),input.receipts) ||
            !sameHeads(peer.receipts,input.receipts) || input.receipts.some((r,i)=>r.login!==peer.account || r.reviewId!==peer.receipts[i].reviewId) ||
            capacity(peer.reviewer).account!==peer.account || capacity(peer.reviewer).technicalReviewer===false ||
            t.evidence.ci!=='success' || t.evidence.review!=='approved') invalid('Review receipt mismatch or checks not green');
          board.peer={...peer,verifiedBy:actor,verifiedAt:stamp()};
        }
        board.progressAt=stamp();
        put('task',t.id,{...t,board,updatedAt:board.progressAt,comments:[...t.comments,{id:randomUUID(),author:actor,createdAt:board.progressAt,text:operation+': '+JSON.stringify(input.heads??input.receipts)+' '+(input.note??'')}]});
        save(project,cfg);
        return {version:config(project).version};
      }
      if (operation === 'board.decision') {
        if (cfg.paused || !perms.has('write')) denied();
        const t=rows.find(row=>row.id===input.id && active(row) && !row.board.planning);
        if (!t || !input.note.trim() || t.board.assignment!==input.assignment ||
            !t.board.terminal || t.board.terminal.event!==input.event || currentSession(t)?.event!==input.event)
          invalid('Select the current confirmed terminal event and supply evidence');
        const decision={outcome:input.outcome,by:actor,at:stamp(),note:input.note.trim()};
        if (input.outcome==='park') {
          if(t.board.execution && observedState(t,Date.parse(stamp()))!=='ended') invalid('Check dispatcher execution and handoff before parking');
          if (!human || t.nativeStatus!=='in_progress' || t.board.terminal.childHold) denied();
          move(principal,t,'blocked',decision.note);
          return {version:config(project).version};
        }
        // A later escalation may request help, but cannot revoke a child hold.
        if (input.outcome==='active_child') {
          if (human || t.nativeStatus!=='in_progress' || !t.assignees.includes(actor) || principal.id===cfg.controller) denied();
        } else if (!human && (principal.id!==cfg.controller || !perms.has('assign'))) denied();
        const pending=t.board.alert?.question;
        if (input.outcome==='answer') {
          if (!human || !pending || t.board.alert.id!==input.alertId) denied();
        } else if (pending && input.outcome==='active_child') {
          // An outstanding question must never prevent the worker from fencing
          // its checkout. Preserve the question, receipt and decision identity.
          if (t.board.terminal.childHold) return {version:cfg.version};
          const terminal={...t.board.terminal,childHold:true,childEvidence:decision};
          put('task',t.id,{...t,board:{...t.board,terminal},comments:[...t.comments,
            {id:randomUUID(),author:actor,createdAt:decision.at,text:'active_child: '+decision.note}]});
          save(project,cfg);
          return {version:config(project).version};
        } else if (pending) {
          if (input.outcome==='escalate') return {version:cfg.version};
          invalid('Operator decision pending');
        }
        if (input.outcome==='investigate' && (!t.board.followUp || t.board.followUp.at<=Date.parse(stamp()) ||
            !t.board.followUp.owner?.trim() || t.board.followUp.evidence===decision.note))
          invalid('Schedule a future accountable follow-up and record distinct findings first');
        if (input.outcome==='escalate' && (!input.category || !input.question?.trim() ||
            input.question.trim()===decision.note || /[\r\n]/.test(input.question)))
          invalid('Provide category and short question for a genuine operator decision; use investigate for internal checks');
        const board={...t.board,terminal:{...t.board.terminal,decision,childHold:input.outcome==='active_child' || !!t.board.terminal.childHold}};
        if (input.outcome==='escalate') {
          board.needsOperator=true;
          board.alert={id:randomUUID(),at:decision.at,reason:decision.note,category:input.category,question:input.question.trim()};
        } else {
          delete board.needsOperator;
          delete board.alert;
          if (input.outcome==='answer') {
            board.followUp={automatic:true,at:Date.parse(decision.at),owner:cfg.controller,evidence:'Operatorantwort im Verlauf prüfen. Kein automatischer Neustart.'};
          }
        }
        put('task',t.id,{...t,board,comments:[...t.comments,{id:randomUUID(),author:actor,createdAt:decision.at,text:input.outcome+': '+(board.alert?.question ? board.alert.question+' — ' : input.outcome==='answer' ? pending+' — ' : '')+decision.note}]});
        save(project,cfg);
        return {version:config(project).version};
      }
      if (operation === 'board.follow_up') {
        if (cfg.paused || !cfg.remindMinutes || !cfg.controller || (!human && (principal.id !== cfg.controller || !perms.has('write') || !perms.has('assign')))) denied();
        const t = rows.find(row=>row.id === input.id && row.board && !row.board.planning &&
          ['ready','blocked','review','in_progress'].includes(row.nativeStatus));
        if (!t || !input.owner.trim() || !input.note.trim()) invalid('Select open work, owner and required evidence');
        const at = Date.parse(stamp()) + input.minutes * 60000;
        if (!human && t.board.followUp && t.board.followUp.at <= at) invalid('Cannot postpone an outstanding inspection');
        const followUp = {at, owner:input.owner.trim(), evidence:input.note.trim()};
        put('task',t.id,{...t,board:{...t.board,followUp},comments:[...t.comments,{
          id:randomUUID(),author:actor,createdAt:stamp(),text:`Follow-up ${new Date(at).toISOString()} · ${followUp.owner}: ${followUp.evidence}`}]});
        save(project,cfg);
        return {version:config(project).version,followUp};
      }
      if (operation === 'board.contract') {
        if (cfg.paused || (!human && (principal.id !== cfg.controller || !perms.has('write') || !perms.has('assign')))) denied();
        const t = rows.find(row=>row.id === input.id && active(row) && !row.board.planning);
        if (!t || !input.note.trim() || t.board.contract) invalid('Supply evidence for an active unpublished interface');
        const contract = {evidence:input.note, author:actor, at:stamp()};
        put('task',t.id,{...t,board:{...t.board,contract,progressAt:contract.at},updatedAt:contract.at,
          comments:[...t.comments,{id:randomUUID(),text:'Interface: '+input.note,author:actor,createdAt:contract.at}]});
        save(project,cfg);
        reconcile(project);
        return {version:config(project).version};
      }
      if(operation==='board.cancel_review_queue'){
        const t=rows.find(row=>row.id===input.id && row.board?.reviewQueue);
        if(!t || !input.note.trim() || (!human && (principal.id!==cfg.controller || !perms.has('write') || !perms.has('assign'))))denied();
        const board={...t.board};delete board.reviewQueue;
        put('task',t.id,{...t,board,comments:[...t.comments,{id:randomUUID(),author:actor,createdAt:stamp(),text:'Queue cancelled: '+input.note}]});
        save(project,cfg);return {version:cfg.version+1};
      }
      if (operation === 'board.request_review' || operation === 'board.review_result') {
        const t = rows.find(row => row.id === input.id && row.board && row.nativeStatus === 'review');
        if (!t || !input.note.trim()) invalid('Select a review card and supply evidence or instructions');
        if (principal.kind !== 'agent' || !perms.has('write') || !t.assignees.includes(actor)) denied();
        let peer;
        if (operation === 'board.request_review') {
          if (cfg.paused || principal.id !== cfg.controller || !perms.has('assign')) denied();
          const wait=reviewWait(t,dependencies(t));
          if(wait==='prerequisite')invalid('Integration prerequisites still open');
          if(wait==='open-pr-required')invalid('Bind an open PR via board.evidence first');
          if(wait==='already-reviewed')invalid('Head already reviewed');
          if(wait)invalid('Review unavailable: '+wait);
          if(input.reviewer && t.board.reviewQueue)invalid('Cancel the queued review first');
          const workers=inspect(project,cfg,rows).workers;
          if(!input.reviewer){
            if(t.board.terminal || t.board.needsOperator)invalid('Resolve terminal assignment first');
            if(!workers.some(w=>w.agent!==cfg.controller && w.agent!==t.board.implementer && w.technicalReviewer===true && w.account && w.account.toLowerCase()!==capacity(t.board.implementer)?.account?.toLowerCase())) invalid('No independent technical account configured');
            if(!t.board.reviewQueue){
              const reviewQueue={controller:cfg.controller,assignment:t.board.assignment,heads:delivery(t),note:input.note,at:stamp()};
              put('task',t.id,{...t,board:{...t.board,reviewQueue}});
              save(project,cfg);
            }
            refill(project);
            return {version:config(project).version,queued:!!get('task',t.id).board.reviewQueue};
          }
          const choice=reviewOptions(t,cfg,workers,capacity(t.board.implementer)?.account).find(w=>w.agent===input.reviewer);
          if(choice?.reason==='capacity')invalid('Reviewer capacity exhausted');
          if(choice?.reason==='already-reported')invalid('Reviewer already reported on this head');
          if(!choice || choice.reason)invalid('Independent technical reviewer account required');
          assignReview(t,workers.find(w=>w.agent===input.reviewer),input.note,actor);
          save(project,cfg);
          return {version:config(project).version};
        } else {
          const prior = t.board.peer;
          if (!prior?.pending || principal.id !== prior.reviewer || input.sha !== prior.sha) denied();
          if (input.sha !== t.evidence?.sha && input.verdict !== 'blocked') invalid('Head changed; report blocked');
          if (input.reason && input.verdict!=='blocked') invalid('Conflict requires blocked verdict');
          if (input.verdict==='approved' && requiresVerification(t)) {
            const profile=capacity(prior.reviewer);
            if (!prior.account || profile.technicalReviewer===false || prior.account!==profile.account || !sameHeads(delivery(t),input.receipts) ||
                !sameHeads(prior.heads,input.receipts) || input.receipts.some(r=>r.login!==prior.account)) invalid('Exact technical account and review receipts required');
          }
          peer = {...prior, pending:false, verdict:input.verdict, reason:input.reason, receipts:input.receipts, result:input.note};
          delete peer.verifiedBy;
          delete peer.verifiedAt;
        }
        const owner = cfg.controller;
        store({...t, assignees:[user(owner)], board:{...t.board, ...(peer.account ? {formalReview:true} : {}), peer, reviewStart:t.comments.length}}, t, actor,
          'Peer review ' + peer.url + ' @ ' + peer.sha + ' · ' + (peer.verdict ?? 'requested') + ': ' + input.note);
        save(project,cfg);
        refill(project);
        return {version:config(project).version};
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
              [t.board.worker, t.board.implementer, t.board.peer?.pending && t.board.peer.reviewer].some((a) => a && !input.workers.includes(a)) &&
              !['done', 'rejected'].includes(t.nativeStatus),
          )
        )
          invalid('Worker still owns a card');
        const next = { ...cfg, ...input };
        save(project, next);
        refill(project);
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
            c.after?.length || c.dependencies?.length || c.workspace)
        )
          invalid('Existing assignment must be one eligible worker with no new prerequisites');
        if (prior && !prior.board && prior.nativeStatus === 'in_progress' && !assigned)
          invalid('Unassigned active task must be resolved first');
        if (prior?.board && !human && prior.nativeStatus !== 'ready') denied();
        if (prior?.board && prior.nativeStatus === 'blocked' && prior.assignees.length)
          invalid('Use board.move to resolve a blocker');
        if (!prior && !c.title?.trim()) invalid('New task requires a title');
        if (c.worker && !cfg.workers.includes(c.worker)) invalid('Worker outside team');
        if (c.dependencies && c.after) invalid('Use either after or dependencies');
        const edges = c.dependencies ?? c.after?.map(key=>({key,type:'hard'}));
        if (edges && new Set(edges.map(e=>e.key)).size !== edges.length) invalid('Duplicate dependency');
        if (prior?.board?.awaitingIntegration) invalid('Prepared work cannot be replanned');
        if (!human && prior?.board?.workspace && c.workspace && prior.board.workspace !== c.workspace)
          invalid('Only operator may replace a reserved workspace');
        if (!human && edges && prior?.board) {
          for (const key of [...prior.board.after,...(prior.board.satisfied ?? [])]) {
            const type = prior.board.dependencies?.find(e=>e.key === key)?.type ?? 'hard';
            if (!edges.some(e=>e.key === key && e.type === type)) invalid('Only operator may replace existing prerequisites');
          }
        }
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
            after: edges?.map(e=>e.key) ?? prior?.board?.after ?? [],
            ...(edges ? {dependencies:edges} : {}),
            ...(c.workspace ? {workspace:c.workspace} : {}),
            ...(c.preparation!==undefined ? {preparation:c.preparation} : {}),
            satisfied: edges === undefined ? (prior?.board?.satisfied ?? []) : [],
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
      if (next.board) {
        next.board = {...next.board, progressAt:changed ? evidence.observedAt : progressAt(task)};
        if (changed) {
          if(old?.sha!==snapshot.sha || snapshot.state!=='open')delete next.board.reviewQueue;
          if (next.board.acceptedSha) next.board.acceptedSha=null;
          if (next.board.peer?.verifiedBy) next.board.peer={...next.board.peer,verifiedBy:null};
          // CI changes are not an answer to a controller's operator question.
          if (next.board.terminal?.decision?.outcome!=='escalate') {
            delete next.board.needsOperator;
            delete next.board.alert;
          }
        }
      }
      put('task', id, next);
      if(next.board?.reviewQueue)reconcile(project);
      return true;
    });
  }
  function inspections(now) {
    const result = [];
    for (const t of listTasks()) {
      if (!t.board || t.completed || !t.sessions?.length) continue;
      const cfg = config(t.project);
      if (cfg.paused || cfg.archived || t.board.reviewQueue || (!active(t) && (!cfg.remindMinutes || now-Date.parse(progressAt(t))<cfg.remindMinutes*60000))) continue;
      const s = currentSession(t);
      if (s && permitted(s.agent,t.project)) result.push({agent:s.agent, event:s.event, stream:s.stream});
    }
    return result;
  }
  function supervise(project, now, observations,executions) {
    return tx(()=>{
      const cfg=config(project), interval=cfg.remindMinutes*60000;
      if(cfg.paused || cfg.archived || !cfg.controller)return;
      const rows=tasks(project), owner=user(cfg.controller);
      // A settled chat is not proof that delegated work or checkout writes
      // have stopped. Persist the observation, never replay or free on it.
      let changed=false;
      for (const t of rows) {
        if (!active(t) || t.board.planning && !t.board.reminder || t.board.reviewQueue) continue;
        const session=currentSession(t);
        if (!session || !permitted(session.agent,project)) continue;
        const snapshot=executions.get(session.event);
        if(snapshot){
          const old=t.board.execution;
          const execution={event:session.event,assignment:t.board.assignment,snapshot,observedAt:stamp()};
          if(old?.event!==session.event || JSON.stringify(old.snapshot)!==JSON.stringify(snapshot))changed=true;
          t.board={...t.board,execution};
          put('task',t.id,t);
        }
        if(t.board.reminder) continue;
        if(observations.get(session.event)!==true || t.board.terminal?.event===session.event) continue;
        t.board={...t.board,terminal:{event:session.event,assignment:t.board.assignment,at:stamp()}};
        put('task',t.id,t);
        changed=true;
      }
      if (changed) save(project,cfg);
      if(!interval)return;
      const reminders = rows.filter(t=>t.board?.reminder);
      const claimed = new Set();
      for (const reminder of reminders.filter(t=>!t.completed && t.assignees.includes(owner))) {
        for (const claim of inspectionClaims(reminder, rows)) {
          const current=rows.find(t=>t.id===claim.id);
          if (current?.board && revision(current)===claim.revision) claimed.add(claim.id);
        }
        // Never launch a second controller turn over a possibly stopped or delegated run.
        const session = currentSession(reminder);
        const snapshot=session && executions.get(session.event);
        if (session && permitted(cfg.controller,project) && permissions({kind:'agent',id:cfg.controller},project).has('assign') &&
            retryInspection(reminder,rows,snapshot,owner)) {
          // Task refs are the write fence for complete_task and comments. Never recycle
          // a retired ref: an old controller may still submit its delayed result.
          const id=randomUUID(), at=stamp();
          put('task',reminder.id,{...reminder,completed:true,completedAt:at,nativeStatus:'rejected',assignees:[],
            board:{...reminder.board,superseded:id,needsOperator:false,alert:undefined}});
          store({id,project,title:reminder.title,description:reminder.description,author:'system',createdAt:at,comments:[],
            board:{key:id,planning:true,reminder:true,claims:inspectionClaims(reminder,rows),attempt:2,previousEvent:session.event,
              inspection:reminder.board.inspection??reminder.id,reviewStart:0,after:[]},nativeStatus:'in_progress',assignees:[owner]},undefined,'system',
            'Erneute Projektprüfung nach bestätigtem Ausfall #'+session.event);
          save(project,cfg);continue;
        }
        const terminal = session && (observations.get(session.event) === true || snapshot?.settled && snapshot.direct?.state!=='running');
        const overdue = now - Date.parse(progressAt(reminder)) >= 3 * interval;
        if ((terminal || overdue) && !reminder.board.needsOperator) {
          const reason = terminal ? 'Projektprüfung ohne Abschluss beendet.' : session ? 'Projektprüfung überfällig.' : 'Keine Zustellbestätigung der Projektprüfung.';
          put('task',reminder.id,{...reminder, board:{...reminder.board, needsOperator:true, alert:{id:randomUUID(),reason,at:stamp()}},
            comments:[...reminder.comments,{id:randomUUID(),author:'system',createdAt:stamp(),text:reason+' Operator: Auftrag prüfen und nur bei Freigabe auf dem Originalstream fortsetzen.'}]});
          save(project,cfg);
        }
      }
      if (!permitted(cfg.controller,project) || !permissions({kind:'agent',id:cfg.controller},project).has('assign')) {
        for (const t of rows) {
          if (!t.board || !unresolvedTerminal(t) || t.board.needsOperator) continue;
          const alert={id:randomUUID(),at:stamp(),reason:'Auftrag beendet, Projektleitung nicht erreichbar. Originalauftrag und Kinder prüfen.'};
          put('task',t.id,{...t,board:{...t.board,needsOperator:true,alert}});
          save(project,cfg);
        }
        return;
      }
      const prior=get('supervision',project)??{seen:{}};
      const cooling = prior.at!==undefined && now-prior.at<interval;
      const plan = inspect(project,cfg,rows);
      const due=staleCards(rows,now,interval,plan).filter(t=>!t.board.reminder && !claimed.has(t.id) && (!cooling || unresolvedTerminal(t) || t.board.followUp?.at<=now))
        .map(t=>nextInspection(t,prior,now,interval,observations))
        .filter(item=>item.at<=now).sort((a,b)=>a.at-b.at).slice(0,40);
      if(!due.length)return;
      const id=randomUUID();
      const claims=due.map(({task,next})=>({id:task.id,revision:next.revision}));
      const keys=due.map(({task:t,next})=>t.id+' ('+t.nativeStatus+', '+next.state+', Prüfung '+next.count+')').join(', ');
      const description=`Projektprüfung: ${keys}. Freie Projektplätze: ${plan.free}. Prüfe scheduling, waitingReason und waits in board.read. Plane unabhängige Arbeit bei freier Kapazität, ohne Abhängigkeiten abzuschwächen. Bei terminal ohne Übergang: Auftrag und Kinder prüfen. Keine automatische Freigabe. Laufstatus, Nachweise, Kinder und Kapazität intern klären: board.follow_up und board.decision investigate. Nur für echte Rechte-, Freigabe- oder Fachentscheidungen escalate mit category permission/approval/product und kurzer deutscher Frage in question. board.follow_up ist keine Zustellung. Lies die aktuellen Kommentare. Prüfe bestehende Aufträge und Ergebnisse, kläre offene Reviews und koordiniere die zuständigen Agenten. Für Peer-Reviews board.request_review nutzen, für Korrekturen board.move nach ready mit Feedback. Keine Doppelstarts, keine Review-Kaskade. Keine gestoppten Aufträge neu starten. Bei fehlender Freigabe an Operator eskalieren. Bei unverändertem externem Hindernis genau eine konkrete Blockade dokumentieren. Ergebnis als internal.add_comment, dann complete_task für diese Erinnerung.`;
      store({id,project,title:'Projektprüfung · '+get('project',project).title.slice(0,100),description,author:'system',createdAt:stamp(),comments:[],board:{key:id,planning:true,reminder:true,claims,attempt:1,inspection:id,reviewStart:0,after:[]},nativeStatus:'in_progress',assignees:[owner]},undefined,'system',`Statusprüfung für ${due.length} Aufgaben`);
      const seen=Object.fromEntries(rows.filter(t=>prior.seen[t.id]).map(t=>[t.id,prior.seen[t.id]]));
      for(const {task,next} of due) {
        seen[task.id]=next;
        const board = {...task.board};
        if (board.followUp?.at <= now) {
          board.lastFollowUp=board.followUp;
          delete board.followUp;
        }
        if (next.count >= 3 && !board.needsOperator) {
          board.needsOperator=true;
          board.alert={id:randomUUID(),at:stamp(),reason:'Drei Prüfungen ohne fachlichen Fortschritt. Entscheidung erforderlich.'};
        }
        put('task',task.id,{...task,board});
      }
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
  function alertDisplayed(task,id) {
    return tx(()=>{
      const t=get('task',task);
      const alert=t?.board?.alert;
      if (!t?.board?.needsOperator || t.completed || (alert?.id ?? t.board.assignment)!==id) return false;
      if (!alert) return true;
      if (!alert.displayedAt) put('task',task,{...t,board:{...t.board,alert:{...alert,displayedAt:stamp()}}});
      return true;
    });
  }
  // A personal decision is a view of the existing card, not another worker
  // assignment. Legacy diagnostics never become operator tasks by inference.
  function decisions() {
    return listTasks().filter(t=>t.board?.needsOperator && t.board.alert?.question && !t.completed && !config(t.project).archived)
      .map(t=>({id:t.board.alert.id,task:t.id,title:t.title,project:t.project,question:t.board.alert.question,at:t.board.alert.at}));
  }
  function alerts() {
    return listTasks().filter(t=>t.board?.needsOperator && !t.completed && !config(t.project).archived)
      .map(t=>({id:t.board.alert?.id ?? t.board.assignment,task:t.id,title:t.title,project:t.project,
        reason:t.board.alert?.reason ?? 'Projektprüfung überfällig',at:t.board.alert?.at ?? t.updatedAt}));
  }
  return { run, move, context, reconcile, config, recordEvidence, handoffs, settled, supervise, inspections, alerts, alertDisplayed, decisions };
}
