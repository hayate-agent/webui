// HTTP surface of the central Work Items service, answered by the WebUI backend itself (not proxied to an agent).
//   Operator (WebUI session, checked against the agent's /api/auth like speech input):
//     GET  /api/work-items/v1/status                 connection, storage, agents and their connection state
//     POST /api/work-items/v1/ops/<op>               any plugin operation as the operator ({ ok, ... })
//     GET  /api/work-items/v1/projects/<id>/acl      view a project ACL      POST: replace it ({ entries })
//     POST /api/work-items/v1/agents/<id>/enrollment one single-use code and matching setup prompt
//     POST /api/work-items/v1/agents/<id>/connect    start automatic setup over the paired AgentLink
//     POST /api/work-items/v1/agents/<id>/install    install/run prompt when the agent has no live connection (once a day)
//     GET  /api/work-items/v1/deliveries             undelivered assignment events to push over AgentLink; POST acks them
//   Agent (machine requests, no cookie/origin):
//     POST /api/work-items/v1/enroll                 { code } -> { connection, label, mcpUrl, token, expiresAt }
//     POST /api/work-items/v1/mcp                    MCP JSON-RPC with Authorization: Bearer <token>
import { randomBytes, createHash } from 'node:crypto';
import { mcpMessage } from './mcp.mjs';
import { installPrompt, assignmentPrompt } from './install.mjs';
import { CENTRAL_FEATURE } from './service.mjs';

export const PREFIX = '/api/work-items/v1';
export const MACHINE_ROUTES = [`${PREFIX}/enroll`, `${PREFIX}/mcp`];
const MAX_BODY = 256 * 1024;
const ENROLLMENT_MS = 10 * 60000, INSTALL_RETRY_MS = 24 * 3600000;
const status = (code, message) => Object.assign(Error(message), { status: code });
const json = (res, code, value) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
const sha = value => createHash('sha256').update(value).digest('hex');

async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) throw status(413, 'Request too large'); chunks.push(chunk); }
  if (!size) return {};
  try { const value = JSON.parse(Buffer.concat(chunks).toString()); if (value && typeof value === 'object') return value; } catch { /* below */ }
  throw status(400, 'Invalid JSON');
}

/** Shared enrollment and per-event delivery for browser and server sync. */
export function workItemsSetup({ service, origin, now = () => Date.now() }) {
  const mcpUrl = new URL(`${PREFIX}/mcp`, origin).href;
  const connecting = new Map();
  const enrollment = (agentId, automatic = false) => {
    const code = randomBytes(24).toString('base64url'), expiresAt = now() + ENROLLMENT_MS;
    service.record('enrollment', sha(code), { agentId, expiresAt, automatic });
    return { code, expiresAt, connection: service.connection, label: service.label, endpoint: new URL(`${PREFIX}/enroll`, origin).href, mcpUrl };
  };
  function automaticallyConnect(agentId, connectAgent) {
    if (!connectAgent) throw status(503, 'Automatic Work Items setup is unavailable');
    const pending = connecting.get(agentId);
    if (pending) return pending;
    const invitation = enrollment(agentId, true), key = sha(invitation.code);
    const task = (async () => {
      try {
        const result = await connectAgent(agentId, { action: 'work-items-central', operation: 'connect', endpoint: invitation.endpoint, code: invitation.code, connection: invitation.connection });
        const { grantId } = service.record('enrollment', key) ?? {};
        if (result?.connected !== true || result.connection !== service.connection || !grantId || !service.finishEnrollmentGrant(grantId, true)) {
          throw status(502, 'The agent did not confirm Work Items setup. Retry when it is online, or create a setup prompt.');
        }
        return { connected: true, connection: service.connection };
      } finally {
        // No later redemption for an abandoned automatic attempt. A later retry gets a fresh code.
        const record = service.record('enrollment', key);
        if (record) {
          if (record.grantId) service.finishEnrollmentGrant(record.grantId, false);
          service.record('enrollment', key, { ...record, expiresAt: 0 });
        }
      }
    })().finally(() => connecting.delete(agentId));
    connecting.set(agentId, task);
    return task;
  }
  // The legacy setup run is due at most once per retry interval while there is no live grant.
  const install = (record, failed) => {
    if (Number(record.grantExpiresAt) > now()) return { due: false };
    if (failed === true) { service.record('agent', record.id, { ...record, installRequestedAt: null }); return { due: false }; }
    if (Number(record.installRequestedAt) > now() - INSTALL_RETRY_MS) return { due: false };
    const requestedAt = now();
    const invitation = enrollment(record.id);
    service.record('agent', record.id, { ...record, installRequestedAt: requestedAt });
    return { due: true, title: 'Connect Work Items', prompt: installPrompt(invitation), invitation, day: new Date(requestedAt).toISOString().slice(0, 10) };
  };
  // ONE delivery per event: its identity (event seq -> chat key) never changes when the ack is lost, new assignments
  // arrive or the backend restarts, so a re-delivery reuses the same chat and the agent gets every assignment once.
  const deliveries = () => service.agents().filter(a => a.connected)
    .flatMap(a => service.pending(a.id).map(event => ({ agentId: a.id, events: [event], title: 'Work Items assignment',
      prompt: assignmentPrompt({ connection: service.connection, label: service.label, events: [event] }) })));
  return { mcpUrl, enrollment, install, deliveries, automaticallyConnect };
}

export function createWorkItemsHttp({ service, addon, operator, origin, connectAgent, machineSync, now = () => Date.now(), setup = workItemsSetup({ service, origin, now }) }) {
  const { mcpUrl, enrollment, install, deliveries, automaticallyConnect } = setup;
  const signedIn = async req => { service.syncAgents(await operator(req)); return { kind: 'operator' }; };
  const agentOf = id => { const a = service.agent(id); if (!a?.connected) throw status(404, 'Agent is not connected to this WebUI'); return a; };
  return async function handle(req, res, url) {
    const route = url.pathname.slice(PREFIX.length);
    try {
      if (!service) throw status(503, 'Work Items storage is unavailable on this WebUI backend');
      const hook = /^\/hooks\/([\w-]{1,80})$/.exec(route);
      if (addon && hook) {
        if (req.method !== 'POST' || url.search || req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers.authorization !== undefined || req.headers['sec-fetch-site'] !== undefined) throw status(403,'Machine request required');
        const chunks=[]; let size=0;
        for await (const chunk of req) { size+=chunk.length; if (size>MAX_BODY) throw status(413,'Request too large'); chunks.push(chunk); }
        const code=await addon.webhook(hook[1],req.headers,Buffer.concat(chunks));
        return json(res,code,{accepted:code===202});
      }
      if (route === '/mcp') {
        if (req.method !== 'POST') throw status(405, 'Method not allowed');
        const principal = service.authenticate(/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]);
        if (!principal) throw status(401, 'Unknown, expired or foreign Work Items grant');
        const message = await body(req);
        const out = Array.isArray(message) ? (await Promise.all(message.slice(0, 50).map(m => mcpMessage(service, principal, m)))).filter(Boolean) : await mcpMessage(service, principal, message);
        if (!out || Array.isArray(out) && !out.length) { res.writeHead(202); return res.end(); }
        return json(res, 200, out);
      }
      if (route === '/enroll') {
        if (req.method !== 'POST') throw status(405, 'Method not allowed');
        const { code } = await body(req);
        const key = typeof code === 'string' && /^[A-Za-z0-9_-]{32}$/.test(code) ? sha(code) : undefined;
        const record = key && service.record('enrollment', key);
        if (!record || record.expiresAt <= now() || record.used || !service.agent(record.agentId)?.connected) throw status(401, 'Unknown or expired enrollment code');
        const grant = service.issueGrant(record.agentId, { setupUntil: record.automatic ? record.expiresAt : undefined });
        service.record('enrollment', key, { ...record, used: true, ...(record.automatic ? { grantId: grant.id } : { expiresAt: 0 }) });
        return json(res, 200, { connection: service.connection, label: service.label, mcpUrl, token: grant.token, expiresAt: grant.expiresAt });
      }
      const principal = await signedIn(req);
      const settings = /^\/projects\/([\w-]{1,80})\/automation$/.exec(route);
      if (addon && settings && ['GET','POST'].includes(req.method)) {
        service.getAcl(principal,settings[1]);
        const change=req.method==='POST'?await body(req):undefined;
        try { return json(res,200,{bindings:await addon.settings(settings[1],change)}); }
        catch { throw status(400,'Invalid automation configuration'); }
      }
      if (route === '/alerts/displayed' && req.method === 'POST') {
        const {task,id}=await body(req);
        if (typeof task!=='string' || typeof id!=='string') throw status(400,'Expected task and alert IDs');
        return json(res,200,{ok:service.alertDisplayed(task,id)});
      }
      if (route === '/assignment-index' && req.method === 'GET') return json(res,200,{entries:service.assignmentIndex()});
      if (route === '/status' && req.method === 'GET') return json(res, 200, { connection: service.connection, label: service.label, storage: service.storageBackend, decisions:service.decisions(), ...(addon ? {projectAddon:1} : {}), ...(machineSync ? { machineSync: true } : {}),
        mcpUrl, agents: service.agents().filter(a => a.connected).map(({ id, name, agentType, features, grantExpiresAt, installRequestedAt }) => ({ id, name, agentType,
          connected: Number(grantExpiresAt) > now(), push: features.includes(CENTRAL_FEATURE), installRequestedAt: installRequestedAt ?? null })) });
      const op = /^\/ops\/([a-z_]{1,40})$/.exec(route);
      if (op && req.method === 'POST') return json(res, 200, await service.tool(principal, op[1], await body(req)));
      const acl = /^\/projects\/([A-Za-z0-9_-]{1,80})\/acl$/.exec(route);
      if (acl && req.method === 'GET') return json(res, 200, service.getAcl(principal, acl[1]));
      if (acl && req.method === 'POST') {
        const { entries } = await body(req);
        try { return json(res, 200, service.setAcl(principal, acl[1], entries)); } catch (error) { throw status(error.code === 'not_found' ? 404 : 400, error.message); }
      }
      const agent = /^\/agents\/([A-Za-z0-9_-]{1,80})\/(enrollment|install|connect)$/.exec(route);
      if (agent && req.method === 'POST') {
        if (agent[2] === 'connect') {
          await body(req);
          const record = agentOf(agent[1]);
          if (Number(record.grantExpiresAt) > now()) return json(res, 200, { connected: true, connection: service.connection });
          return json(res, 200, await automaticallyConnect(record.id, connectAgent && ((id, input) => connectAgent(req, id, input))));
        }
        const record = agentOf(agent[1]);
        if (agent[2] === 'enrollment') {
          const invitation = enrollment(record.id);
          return json(res, 200, { ...invitation, prompt: installPrompt(invitation) });
        }
        const { invitation: _invitation, ...result } = install(record, (await body(req))?.failed);
        return json(res, 200, result);
      }
      if (route === '/deliveries' && req.method === 'GET') {
        // Pushed over AgentLink (a chat in the agent) by the operator's dashboard or the server-side sync; acknowledged
        // only after it was accepted.
        return json(res, 200, { connection: service.connection, label: service.label, deliveries: deliveries() });
      }
      if (route === '/deliveries' && req.method === 'POST') {
        const { delivered, receipt } = await body(req);
        if (!Array.isArray(delivered) || delivered.length > 500 || delivered.some(seq => !Number.isSafeInteger(seq) || seq < 1)) throw status(400, 'Invalid delivery receipt');
        if(receipt && (delivered.length!==1 || typeof receipt.streamId!=='string' || !/^[\w-]{1,160}$/.test(receipt.streamId) || typeof receipt.messageId!=='string' || !/^[\da-f-]{36}$/i.test(receipt.messageId)))throw status(400,'Invalid stream receipt');
        for (const seq of delivered) service.ack(seq,receipt);
        return json(res, 200, { acknowledged: delivered.length });
      }
      throw status(404, 'Not found');
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      json(res, error.status ?? (error.code === 'forbidden' ? 403 : 500), { error: error.status || error.code ? error.message : 'Work Items request failed' });
    }
  };
}
