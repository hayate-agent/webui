// HTTP surface of the central Work Items service, answered by the WebUI backend itself (not proxied to an agent).
//   Operator (WebUI session, checked against the agent's /api/auth like speech input):
//     GET  /api/work-items/v1/status                 connection, storage, agents and their connection state
//     POST /api/work-items/v1/ops/<op>               any plugin operation as the operator ({ ok, ... })
//     GET  /api/work-items/v1/projects/<id>/acl      view a project ACL      POST: replace it ({ entries })
//     POST /api/work-items/v1/agents/<id>/enrollment single-use code for that agent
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

/**
 * @param service  createWorkItemsService() result (undefined when storage is unavailable: every route answers 503)
 * @param operator async req => roster ([{ id, name, agentType, features }]) of the signed-in operator; throws { status } otherwise
 * @param origin   public WebUI origin (the MCP URL agents use)
 */
export function createWorkItemsHttp({ service, operator, origin, now = () => Date.now() }) {
  const mcpUrl = new URL(`${PREFIX}/mcp`, origin).href;
  const enrollment = agentId => {
    const code = randomBytes(24).toString('base64url'), expiresAt = now() + ENROLLMENT_MS;
    service.record('enrollment', sha(code), { agentId, expiresAt });
    return { code, expiresAt, connection: service.connection, label: service.label, endpoint: new URL(`${PREFIX}/enroll`, origin).href, mcpUrl };
  };
  const signedIn = async req => { service.syncAgents(await operator(req)); return { kind: 'operator' }; };
  const agentOf = id => { const a = service.agent(id); if (!a?.connected) throw status(404, 'Agent is not connected to this WebUI'); return a; };
  return async function handle(req, res, url) {
    const route = url.pathname.slice(PREFIX.length);
    try {
      if (!service) throw status(503, 'Work Items storage is unavailable on this WebUI backend');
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
        if (!record || record.expiresAt <= now()) throw status(401, 'Unknown or expired enrollment code');
        service.record('enrollment', key, { ...record, expiresAt: 0 }); // single use; pruned later
        const grant = service.issueGrant(record.agentId);
        return json(res, 200, { connection: service.connection, label: service.label, mcpUrl, token: grant.token, expiresAt: grant.expiresAt });
      }
      const principal = await signedIn(req);
      if (route === '/status' && req.method === 'GET') return json(res, 200, { connection: service.connection, label: service.label, storage: service.storageBackend,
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
      const agent = /^\/agents\/([A-Za-z0-9_-]{1,80})\/(enrollment|install)$/.exec(route);
      if (agent && req.method === 'POST') {
        const record = agentOf(agent[1]);
        if (agent[2] === 'enrollment') return json(res, 200, enrollment(record.id));
        // The install/run step, started as if by the operator: once per agent and day while it has no live connection.
        // {failed: true}: the dashboard could not open the chat, so the step is due again on the next sync.
        if ((await body(req))?.failed === true) { service.record('agent', record.id, { ...record, installRequestedAt: null }); return json(res, 200, { due: false }); }
        if (Number(record.grantExpiresAt) > now() || Number(record.installRequestedAt) > now() - INSTALL_RETRY_MS) return json(res, 200, { due: false });
        service.record('agent', record.id, { ...record, installRequestedAt: now() });
        return json(res, 200, { due: true, title: 'Connect Work Items', prompt: installPrompt(enrollment(record.id)) });
      }
      if (route === '/deliveries' && req.method === 'GET') {
        // Pushed by the operator's dashboard over AgentLink (a chat in the agent); acknowledged only after it was accepted.
        return json(res, 200, { connection: service.connection, label: service.label, deliveries: service.agents().filter(a => a.connected)
          .map(a => { const events = service.pending(a.id); return { agentId: a.id, events, title: 'Work Items assignment', prompt: events.length ? assignmentPrompt({ connection: service.connection, label: service.label, events }) : '' }; })
          .filter(d => d.events.length) });
      }
      if (route === '/deliveries' && req.method === 'POST') {
        const { delivered } = await body(req);
        if (!Array.isArray(delivered) || delivered.length > 500 || delivered.some(seq => !Number.isSafeInteger(seq) || seq < 1)) throw status(400, 'Invalid delivery receipt');
        for (const seq of delivered) service.ack(seq);
        return json(res, 200, { acknowledged: delivered.length });
      }
      throw status(404, 'Not found');
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      json(res, error.status ?? (error.code === 'forbidden' ? 403 : 500), { error: error.status || error.code ? error.message : 'Work Items request failed' });
    }
  };
}
