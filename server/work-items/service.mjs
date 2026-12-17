// Central Work Items service of one WebUI backend (rule work-items-central-webui-backend).
// - One WebUI = one connection ID (`webui-<hash of its instance ID>`, never a fixed name) = one storage scope. An agent that is a
//   member of several WebUIs gets one connection per WebUI; data, grants and ACLs never cross scopes.
// - The operations, references and results are the plugin's (vendored contract.mjs), so agent tools are identical to the local ones.
// - Project ACLs: no ACL record = every connected agent may do everything (the default). An ACL lists principals
//   (`operator`, `agents` = every connected agent, `agent:<id>`) with permissions read / write / assign / manage.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { WorkItems, ops, problem, schema as s, action, validate, task as taskView, fail, patch, WorkError } from './contract.mjs';

import { collaboration, collaborationActions } from './collaboration.mjs';
import { projectBoard, boardActions } from './board.mjs';

export const PERMISSIONS = ['read', 'write', 'assign', 'manage'];
export const DEFAULT_PROJECT = { id: 'default', title: 'Inbox' };
export const CENTRAL_FEATURE = 'work-items-central-v1';
const DAY = 86400000;
const hash = value => createHash('sha256').update(String(value)).digest('hex');
export const connectionFor = instanceId => {
  if (typeof instanceId !== 'string' || !/^[A-Za-z0-9_.:-]{8,200}$/.test(instanceId)) throw Error('Invalid WebUI instance ID');
  return `webui-${hash(instanceId).slice(0, 16)}`;
};
const principalPattern = /^(operator|agents|agent:[A-Za-z0-9_-]{1,80})$/;
const aclSchema = s.obj({ entries: { type: 'array', maxItems: 100, items: s.obj({
  principal: { type: 'string', pattern: principalPattern.source },
  permissions: { type: 'array', maxItems: 4, items: { type: 'string', enum: PERMISSIONS } },
}, ['principal', 'permissions']) } }, ['entries']);
const find = (row, type) => row ?? fail('not_found', `${type} not found`);

export function createWorkItemsService({ storage, instanceId, label = 'WebUI', now = () => Date.now(),
  retention = { completedTaskMs: 90 * DAY, eventMs: 30 * DAY }, grantMs = 30 * DAY }) {
  const connection = connectionFor(instanceId), scope = connection;
  const get = (kind, id) => storage.get(scope, kind, id);
  const put = (kind, id, data) => storage.put(scope, kind, id, data);
  const tx = fn => storage.transaction(fn);
  if (!get('project', DEFAULT_PROJECT.id)) put('project', DEFAULT_PROJECT.id, { ...DEFAULT_PROJECT, createdAt: new Date(now()).toISOString(), createdBy: 'operator' });

  const agentKey = principal => principal.kind === 'agent' ? `agent:${principal.id}` : 'operator';
  const connected = id => get('agent', id)?.connected === true;
  /** Effective permissions of a principal on a project. */
  function permissions(principal, projectId = DEFAULT_PROJECT.id) {
    if (principal.kind === 'operator') return new Set(PERMISSIONS);
    if (principal.kind !== 'agent' || !connected(principal.id)) return new Set();
    return configuredPermissions(principal,projectId);
  }
  // Only for reconciling existing plans, never for authenticating a caller.
  function configuredPermissions(principal,projectId){
    if (!get('agent',principal.id)) return new Set();
    const acl = get('acl', projectId);
    if (!acl) return new Set(PERMISSIONS); // Default: all connected agents may do everything.
    const out = new Set();
    for (const entry of acl.entries) if (entry.principal === 'agents' || entry.principal === agentKey(principal)) entry.permissions.forEach(p => out.add(p));
    return out;
  }
  const require = (principal, projectId, permission) => {
    if (permission!=='read' && get('project',projectId ?? DEFAULT_PROJECT.id)?.archived) fail('forbidden','Archived project is read only');
    if (!permissions(principal, projectId ?? DEFAULT_PROJECT.id).has(permission)) fail('forbidden', `Missing ${permission} permission on this project`);
  };
  const projectOf = t => t.project ?? DEFAULT_PROJECT.id;
  const users = () => [{ id: 'operator', name: 'Operator' }, ...storage.list(scope, 'agent').filter(a => a.connected).map(a => ({ id: `agent:${a.id}`, name: a.name }))];
  const checkUsers = ids => { const known = new Set(users().map(u => u.id)); for (const id of ids) if (!known.has(id)) fail('not_found', 'User not found'); };
  const stamp = () => new Date(now()).toISOString();
  const status = (t, value) => ({ ...t, completed: value === 'done', nativeStatus: value, completedAt: value === 'done' ? (t.completedAt ?? stamp()) : null });
  const visible = t => { const { comments, completedAt, createdAt, updatedAt, sessions, ...rest } = t; return { ...rest, ...board.context(t) }; };
  /** Newly assigned agents get a durable event: pulled with list_assignment_events, pushed over AgentLink by deliver(). */
  const announce = (t, before = []) => {
    for (const user of t.assignees ?? []) if (user.startsWith('agent:') && !before.includes(user)) {
      const event={type:'assignment_added',agent:user.slice(6),detectedAt:stamp(),taskId:t.id,...(t.board?{assignment:t.board.assignment}:{})};
      const seq=storage.append(scope,event,now());
      put('assignment-link',String(seq),{...event,seq});
    }
  };
  const board = projectBoard({ get, put, tx, listTasks: () => storage.list(scope,'task'), permissions, configuredPermissions, stamp, announce,
    removeProject(project,rows) {
      for(const row of rows) storage.remove(scope,'task',row.id);
      shared.clear(project);
      storage.remove(scope,'supervision',project);
      for(const kind of ['acl','board','project']) storage.remove(scope,kind,project);
    },
  });
  const shared = collaboration({ get, put, stamp, permissions, config:board.config,
    list:kind=>storage.list(scope,kind), remove:(kind,id)=>storage.remove(scope,kind,id) });
  const editable = (principal,t) => {
    if (!t.board || principal.kind === 'operator') return;
    if (!t.assignees.includes(agentKey(principal))) fail('forbidden','Only the current participant may edit a managed task');
  };
  const edit = (principal, id, permission, fn, mode) => tx(() => {
    const t = find(get('task', id), 'Task');
    const finishing=principal.kind==='agent' && t.assignees.includes(agentKey(principal)) && ['comment','done'].includes(mode);
    if (!finishing) require(principal,projectOf(t),permission);
    else if (!permissions(principal,projectOf(t)).has(permission)) fail('forbidden','Missing permission');
    if (t.board) {
      if (t.board.reminder && (t.board.superseded || t.completed)) fail('invalid_input','Inspection attempt already closed');
      if (mode === 'done' && t.board.pendingEvidence) fail('invalid_input','Pending evidence requires controller review via board.move');
      if (mode === 'done') return visible(board.move(principal,t,t.nativeStatus === 'in_progress' && !t.board.planning && principal.kind !== 'operator' ? 'review' : 'done'));
      editable(principal,t);
      if (mode !== 'comment') fail('forbidden','Managed tasks use board.move and internal.add_comment');
      require(principal, projectOf(t), 'read');
    }
    const next = { ...t, ...fn(t), updatedAt: stamp() };
    if (t.board) next.board = {...t.board, progressAt:t.board.progressAt ?? t.updatedAt};
    put('task', id, next); announce(next, t.assignees);
    if (!t.board && !t.completed && next.completed) board.reconcile(projectOf(next), board.config(projectOf(next)));
    return visible(next);
  });

  // Operator-only inbox projection. It has no separate mutable lifecycle:
  // answering the original card or changing its lane removes the entry.
  const personal = principal => principal.kind==='operator' ? board.decisions().map(d=>({
    id:'decision-'+d.id,project:d.project,title:'Entscheidung · '+d.title,description:d.question,
    author:'system',assignees:['operator'],nativeStatus:'open',completed:false,
    extra:{decision:{task:d.task,id:d.id}},
  })) : [];
  function adapter(principal) {
    return {
      status: 'ready',
      list_tasks: () => [...personal(principal), ...storage.list(scope, 'task').filter(t => permissions(principal, projectOf(t)).has('read')).map(visible)],
      get_task: ({ task }) => { if (task.startsWith('decision-')) return find(personal(principal).find(t=>t.id===task),'Task'); const t = find(get('task', task), 'Task'); require(principal, projectOf(t), 'read');
        const result=visible(t), context=shared.context(principal,t);
        if(context) result.extra={...result.extra,projectContext:context};
        return result;
      },
      list_projects: () => storage.list(scope, 'project').filter(p => permissions(principal, p.id).has('read')).map(({ id, title, archived }) => ({ id, title: archived ? `[Archiv] ${title}` : title })),
      get_project: ({ project }) => { const p = find(get('project', project), 'Project'); require(principal, p.id, 'read'); return { id: p.id, title: p.title }; },
      create_project: ({ title }) => { const p = { id: randomUUID(), title, createdAt: stamp(), createdBy: agentKey(principal) }; put('project', p.id, p); return { id: p.id, title }; },
      list_assignable_users: ({ text }) => users().filter(u => !text || u.name.toLowerCase().includes(text.toLowerCase())),
      create_task: ({ project, assignees = [], title, description, due }) => tx(() => {
        if (project) find(get('project', project), 'Project');
        require(principal, project, 'write');
        if (assignees.length && principal.kind !== 'operator' && board.config(project ?? DEFAULT_PROJECT.id).controller) fail('forbidden','Use board.plan for project assignments');
        if (assignees.length) { require(principal, project, 'assign'); checkUsers(assignees); }
        const t = status({ id: randomUUID(), project: project ?? null, assignees, title, description: description ?? null, due: due ?? null, author: agentKey(principal), comments: [], createdAt: stamp(), updatedAt: stamp() }, 'open');
        put('task', t.id, t); announce(t); return visible(t);
      }),
      update_task: ({ task, ...a }) => edit(principal, task, 'write', () => patch(a, { title: 'title', description: 'description', due: 'due' })),
      set_task_project: ({ task, project }) => edit(principal, task, 'write', t => {
        find(get('project', project), 'Project'); require(principal, project, 'write');
        if (principal.kind !== 'operator' && (board.config(projectOf(t)).controller || board.config(project).controller)) fail('forbidden','Managed project boundary');
        return { project };
      }),
      set_task_assignees: ({ task, assignees }) => edit(principal, task, 'assign', t => {
        if (!t.board && principal.kind !== 'operator' && board.config(projectOf(t)).controller) fail('forbidden','Use board.plan for project assignments');
        checkUsers(assignees); return { assignees };
      }),
      complete_task: ({ task }) => edit(principal, task, 'write', t => status(t, 'done'), 'done'),
      reopen_task: ({ task }) => edit(principal, task, 'write', t => status(t, 'open')),
      // `account`: the user id of the caller on THIS WebUI, so an agent can list its own assignments (assignee = user.<connection>.<account>).
      describe: ({ task, project }) => ({ ...(task || project ? {} : { account: agentKey(principal) }), actions: task ? [
        action('internal.add_comment', 'Add a comment', s.obj({ text: s.str }, ['text'])),
        action('internal.list_comments', 'Read comments', s.obj({})),
        action('internal.set_status', 'Move the task to a status', s.obj({ status: { type: 'string', enum: ['open', 'in_progress', 'done'] } }, ['status'])),
      ] : project ? [
        ...boardActions, ...collaborationActions,
        action('webui.get_project_acl', 'Read who may read, write, assign or manage this project (no ACL: every connected agent may do everything)', s.obj({})),
        action('webui.set_project_acl', 'Replace the project ACL; principals: operator, agents (every connected agent), agent:<id>. An empty list restores the default.', aclSchema),
      ] : principal.kind === 'agent' ? [
        action('webui.sync_progress', 'Bind a session progress record to one self-owned task without creating a second assignment chat.', s.obj({
          key: { type: 'string', pattern: '^[a-f0-9]{64}$' }, title: s.str, description: s.long,
          revision: { type: 'integer', minimum: 1 },
        }, ['key', 'title', 'description', 'revision'])),
      ] : [] }),
      async invoke_provider_action({ task, project, action: id, arguments: args }) {
        if (collaborationActions.some(a=>a.id===id)) return tx(()=>({ result:shared.run(principal,project,id,args) }));
        if (id.startsWith('board.')) return { result: board.run(principal,project,id,args) };
        if (id === 'webui.sync_progress') return tx(() => {
          const owner = agentKey(principal), key = hash(`${owner}:${args.key}`);
          const binding = get('progress', key);
          const prior = binding && find(get('task', binding.taskId), 'Task');
          if (prior?.board) fail('forbidden','Managed project task');
          if (prior && prior.author !== owner) fail('forbidden', 'Different task owner');
          const projectId = prior ? projectOf(prior) : DEFAULT_PROJECT.id;
          require(principal, projectId, 'read'); require(principal, projectId, 'write');
          if (prior && !prior.assignees.includes(owner)) fail('forbidden', 'Task reassigned');
          if (prior && (prior.completed || binding.revision >= args.revision)) return { task: visible(prior) };
          if (!prior) require(principal, projectId, 'assign');
          const row = { ...(prior ?? { id: randomUUID(), project: null, author: owner, assignees: [owner], createdAt: stamp(), comments: [], due: null }),
            title: args.title, description: args.description, updatedAt: stamp() };
          const next = status(row, 'in_progress');
          put('task', next.id, next);
          put('progress', key, { taskId: next.id, revision: args.revision });
          // This session already owns the work. An assignment event would fork it.
          return { task: visible(next) };
        });
        if (id === 'webui.get_project_acl') return { result: getAcl(principal, project) };
        if (id === 'webui.set_project_acl') return { result: setAcl(principal, project, args.entries) };
        if (id === 'internal.list_comments') { const t = find(get('task', task), 'Task'); require(principal, projectOf(t), 'read'); return { result: t.comments }; }
        if (id === 'internal.set_status') return { task: edit(principal, task, 'write', t => status(t, args.status)) };
        return { task: edit(principal, task, 'write', t => ({ comments: [...t.comments, { id: randomUUID(), text: args.text, author: agentKey(principal), createdAt: stamp() }] }), 'comment') };
      },
    };
  }

  function getAcl(principal, project = DEFAULT_PROJECT.id) {
    find(get('project', project), 'Project'); require(principal, project, 'read');
    const acl = get('acl', project);
    return acl ? { project, default: false, entries: acl.entries, updatedAt: acl.updatedAt, updatedBy: acl.updatedBy } : { project, default: true, entries: [{ principal: 'agents', permissions: PERMISSIONS }] };
  }
  function setAcl(principal, project = DEFAULT_PROJECT.id, entries) {
    return tx(() => {
      find(get('project', project), 'Project'); require(principal, project, 'manage');
      validate({ entries }, aclSchema, 'acl');
      if (!entries.length) storage.remove(scope, 'acl', project);
      else put('acl', project, { project, entries: entries.map(e => ({ principal: e.principal, permissions: [...new Set(e.permissions)] })), updatedAt: stamp(), updatedBy: agentKey(principal) });
      return getAcl(principal.kind === 'operator' ? principal : { kind: 'operator' }, project);
    });
  }

  function currentDelivery(t, e) {
    if (!t) return false;
    if (!t.board && !board.config(projectOf(t)).controller) return true;
    if (t.completed || !t.assignees.includes(`agent:${e.agent}`)) return false;
    if (!t.board) return true;
    const cfg = board.config(t.project);
    return !cfg.paused && t.board.assignment === e.assignment && permissions({kind:'agent',id:e.agent},t.project).has('write');
  }
  /** Events of the calling agent (all for the operator), in the plugin's list_assignment_events shape. */
  const events = principal => ({
    list(after, limit) {
      const rows = []; let cursor = after, latest = after;
      while (rows.length < limit) {
        const batch = storage.events(scope, cursor, 100); if (!batch.length) break;
        for (const e of batch) {
          cursor = latest = e.seq;
          if (principal.kind === 'agent' && e.agent !== principal.id) continue;
          const t = get('task', e.taskId);
          if (!t || (principal.kind === 'agent' && t.board && !currentDelivery(t,e)) || !permissions(principal, projectOf(t)).has('read')) continue;
          rows.push({ id: e.seq, type: e.type, detectedAt: e.detectedAt, task: taskRef(t) }); if (rows.length >= limit) break;
        }
      }
      return { events: rows, next: rows.at(-1)?.id ?? cursor, latest, truncated: false };
    },
  });
  const descriptor = { id: connection, provider: 'webui', label };
  const taskRef = t => taskView(descriptor, visible(t));
  /** Run one operation exactly like the plugin tool `plugin_work_items_<op>` would. */
  async function run(principal, op, input = {}, signal) {
    const items = new WorkItems({ defaultConnection: connection, events: events(principal) });
    items.register({ ...descriptor, adapter: adapter(principal) });
    return items.run(op, input, signal);
  }
  /** The tool result string of the plugin (`{ ok, ... }`). */
  async function tool(principal, op, input) {
    try { return { ok: true, ...await run(principal, op, input) }; }
    catch (e) { return { ok: false, error: problem(e) }; }
  }

  // Agents: the roster of this WebUI decides who is connected; grants are bearer tokens bound to one agent and this scope.
  function syncAgents(roster) {
    return tx(() => {
      const ids = new Set();
      for (const a of roster) {
        if (!a || typeof a.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(a.id)) continue;
        ids.add(a.id);
        const prior = get('agent', a.id) ?? {};
        put('agent', a.id, { ...prior, id: a.id, name: typeof a.name === 'string' && a.name ? a.name.slice(0, 120) : a.id, agentType: typeof a.agentType === 'string' ? a.agentType : 'hayate',
          features: Array.isArray(a.features) ? a.features.filter(f => typeof f === 'string').slice(0, 200) : [], connected: true, seenAt: stamp() });
      }
      for (const a of storage.list(scope, 'agent')) if (!ids.has(a.id) && a.connected) put('agent', a.id, { ...a, connected: false });
      for (const project of storage.list(scope,'project')) {
        const cfg = get('board',project.id);
        if (cfg && !cfg.paused) board.reconcile(project.id,cfg);
      }
      return [...ids];
    });
  }
  function confirmGrant(agentId, expiresAt) {
    const agent = find(get('agent', agentId), 'Agent');
    put('agent', agentId, { ...agent, grantExpiresAt: Math.max(Number(agent.grantExpiresAt) || 0, expiresAt) });
  }
  function issueGrant(agentId, { setupUntil } = {}) {
    find(get('agent', agentId), 'Agent');
    const token = randomBytes(32).toString('base64url'), expiresAt = now() + grantMs, id = hash(token);
    // An unconfirmed automatic grant is usable for setup, but expires with the invitation if either process stops.
    tx(() => {
      put('grant', id, { agentId, expiresAt: setupUntil === undefined ? expiresAt : Math.min(setupUntil, expiresAt), createdAt: now(), ...(setupUntil === undefined ? {} : { readyExpiresAt: expiresAt }) });
      if (setupUntil === undefined) confirmGrant(agentId, expiresAt);
    });
    return { token, expiresAt, id };
  }
  function finishEnrollmentGrant(id, installConfirmed) {
    const grant = get('grant', id);
    if (!grant?.readyExpiresAt) return false;
    if (!installConfirmed || !connected(grant.agentId) || grant.expiresAt <= now()) { storage.remove(scope, 'grant', id); return false; }
    const { readyExpiresAt, ...record } = grant;
    tx(() => { put('grant', id, { ...record, expiresAt: readyExpiresAt }); confirmGrant(grant.agentId, readyExpiresAt); });
    return true;
  }
  /** Bearer token -> agent principal of THIS WebUI, or undefined (unknown, expired, other WebUI, disconnected agent). */
  function authenticate(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const grant = get('grant', hash(token));
    if (!grant || grant.expiresAt <= now() || !connected(grant.agentId)) return undefined;
    return { kind: 'agent', id: grant.agentId };
  }
  const prune = () => {
    const result=storage.prune({now:now(),...retention});
    for(const link of storage.list(scope,'assignment-link'))if(!get('task',link.taskId))storage.remove(scope,'assignment-link',String(link.seq));
    return result;
  };
  // Pushes only tasks the agent may read NOW: an ACL change or a move into a restricted project stops delivery.
  const pending = (agentId, limit = 50) => {
    if (limit <= 0) return [];
    const rows = []; let size = 1000, offset = 0;
    while (rows.length < limit) {
      // The storage interface has no pending cursor. Grow the window without retiring
      // temporarily inaccessible events, which may become deliverable again.
      const batch = storage.pending(scope, size);
      for (const e of batch.slice(offset)) {
        if (e.agent !== agentId) continue;
        const t = get('task', e.taskId);
        if (!currentDelivery(t,e) || !permissions({kind:'agent',id:agentId},projectOf(t)).has('read')) continue;
        const peer=t.board?.peer;
        const repository=peer?.pending && peer.reviewer===agentId && peer.account &&
          /^(https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\/pulls\/[^/]+$/.exec(peer.url)?.[1];
        rows.push({ id:e.seq, type:e.type, detectedAt:e.detectedAt, task:taskRef(t),
          ...(t.board ? {managed:true} : {}),
          ...(repository ? {requirement:{capability:'forgejo.review',account:peer.account,repository}} : {}) });
        if (rows.length >= limit) break;
      }
      if (batch.length < size) break;
      offset = batch.length; size *= 2;
    }
    return rows;
  };
  const ack = (seq,receipt) => tx(()=>{
    if (receipt?.streamId) {
      const e=storage.events(scope,seq-1,1)[0];
      const t=e?.seq===seq && get('task',e.taskId);
      if (t && currentDelivery(t,e) && !t.sessions?.some(s=>s.event===seq)) {
        const session={event:seq,agent:e.agent,stream:receipt.streamId,assignment:e.assignment,
          messageId:receipt.messageId, expectedPrefix:`New Work Items assignment in ${connection}: ${taskRef(t).ref}.`};
        put('task',t.id,{...t,sessions:[...(t.sessions??[]),session]});
      }
    }
    // A pause/ACL change during submission must not consume the only delivery.
    const link=get('assignment-link',String(seq));
    const card=link && get('task',link.taskId);
    if (card?.board && card.board.assignment===link.assignment && !currentDelivery(card,link)) return;
    storage.ack(scope,seq);
  });
  // Backfill existing rows before startup pruning. Durable links follow task lifetime.
  tx(()=>{
    if(get('migration','assignment-links-v1'))return;
    let cursor=0;
    for(;;){
      const batch=storage.events(scope,cursor,100);if(!batch.length)break;
      for(const event of batch){cursor=event.seq;if(get('task',event.taskId))put('assignment-link',String(event.seq),event);}
    }
    put('migration','assignment-links-v1',{done:true});
  });
  function assignmentIndex() {
    const uuid = (key,salt) => {
      const bytes=createHash('sha256').update(`${salt}\n${key}`).digest().subarray(0,16);
      bytes[6]=(bytes[6]&15)|64; bytes[8]=(bytes[8]&63)|128;
      return bytes.toString('hex').replace(/^(........)(....)(....)(....)(............)$/,'$1-$2-$3-$4-$5');
    };
    const projects=new Set(storage.list(scope,'project').map(p=>p.id));
    const out=[], tasks=new Map(storage.list(scope,'task').filter(t=>projects.has(projectOf(t))).map(t=>[t.id,t]));
    for(const event of storage.list(scope,'assignment-link')){
      const t=tasks.get(event.taskId);if(!t)continue;
      const key=`wi-assign-${connection}-${event.agent}-${event.seq}`;
      out.push({agent:event.agent,task:t.id,event:event.seq,createdAt:event.detectedAt,creationKey:uuid(key,'chat'),messageId:uuid(key,'message')});
    }
    for(const t of tasks.values())for(const session of t.sessions??[])out.push({task:t.id,agent:session.agent,stream:session.stream,event:session.event,messageId:session.messageId});
    return out;
  }
  const inspections = () => board.inspections(now());
  const supervise = (observations = new Map(),executions = new Map()) => {
    for (const p of storage.list(scope,'project')) {
      if (!p.archived && get('board',p.id)?.controller) board.supervise(p.id, now(), observations,executions);
    }
  };
  return { connection, scope, label, assignmentIndex, alerts:board.alerts, decisions:board.decisions, alertDisplayed:board.alertDisplayed, supervise, inspections, handoffs:board.handoffs, settled:board.settled, recordEvidence: board.recordEvidence, run, tool, adapter, permissions, getAcl, setAcl, syncAgents, issueGrant, finishEnrollmentGrant, authenticate, prune, pending, ack,
    agent: id => get('agent', id), agents: () => storage.list(scope, 'agent'), record: (kind, id, data) => data === undefined ? get(kind, id) : put(kind, id, data) };
}
export { ops, problem, WorkError };
