// Server-side Work Items sync of ONE WebUI backend: roster, first setup and assignment delivery without a browser or
// operator session. It authenticates to the agent API with this WebUI's own machine grant (dashboard-api
// /api/work-items-machine/v1, issued and revoked by the operator), never with the operator cookie or an agent token.
//   roster   valid answer -> syncAgents; failed/malformed -> nothing changes (a roster failure never disconnects)
//   setup    connector agents (work-items-central-v1) redeem an enrollment code; others get the install chat once a day
//   delivery one chat per event, key `wi-assign-<connection>-<agent>-<seq>` -> the same chat and message id on every
//            retry (lost answer, restart, browser path); acked only after the agent API reported the send accepted
import { boundedRequest } from '../speech.mjs';
import { workItemsSetup } from './http.mjs';
import { CENTRAL_FEATURE } from './service.mjs';

export const MACHINE_PREFIX = '/api/work-items-machine/v1';
const ASYNC_FEATURE = 'async-chat-create-v1';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param service  central Work Items service of this WebUI
 * @param origin   public WebUI origin (enrollment endpoint and MCP URL told to the agents)
 * @param api      agent API base URL (dashboard-api), `host` its Host authority, `ca`/`servername` its TLS trust
 * @param token    () => machine grant token (read per run, so a replaced or removed grant applies at once)
 */
export function createMachineSync({ service, origin, api, host, ca, servername, token, request = boundedRequest, now = () => Date.now(),
  sleep = delay, maxStartupMs = 60000, log = () => {}, beforeAck = () => {}, setup = workItemsSetup({ service, origin, now }) }) {
  const base = new URL(api);
  const call = async (route, body) => {
    const secret = await token();
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw Object.assign(Error('No Work Items machine grant configured'), { status: 401 });
    const response = await request(new URL(MACHINE_PREFIX + route, base), { method: body === undefined ? 'GET' : 'POST', ca, servername, timeout: 70000,
      headers: { host: host ?? base.host, authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    let data; try { data = JSON.parse(response.bytes.toString()); } catch { data = undefined; }
    return { status: response.status, data };
  };
  // Sends typed data only; the destination API owns the chat identity, title and message.
  const submit = async (agentId, operation, input, asyncCreate) => {
    const deadline = now() + maxStartupMs;
    for (;;) {
      const { status, data } = await call(`/agents/${encodeURIComponent(agentId)}/${operation}`, { ...input, ...(asyncCreate ? { async: true } : {}) });
      if (status === 200 && data?.status === 'accepted' && typeof data.streamId === 'string' && data.streamId && typeof data.messageId === 'string' && data.messageId) return data;
      if (status === 202 && data?.status === 'starting' && now() < deadline) { await sleep(Math.min(5000, Number(data.retryAfterMs) || 1000)); continue; }
      throw Object.assign(Error(data?.error ?? 'Chat not accepted'), { status });
    }
  };
  async function syncRoster(out) {
    let answer;
    try { answer = await call('/agents'); } catch (error) { out.roster = error.status === 401 ? 'unauthorized' : 'unavailable'; return; }
    if (answer.status === 401) { out.roster = 'unauthorized'; return; }
    const agents = answer.data?.agents;
    // Only a valid answer for THIS WebUI is a roster. Anything else is not an empty roster and changes nothing.
    if (answer.status !== 200 || answer.data?.connection !== service.connection || !Array.isArray(agents) || agents.some(a => !a || typeof a.id !== 'string')) { out.roster = 'unavailable'; return; }
    // features null: the agent did not answer now; keep what it announced before.
    service.syncAgents(agents.map(a => { const prior = service.agent(a.id); return { id: a.id, name: a.name, agentType: prior?.agentType,
      features: Array.isArray(a.features) ? a.features : prior?.features ?? [] }; }));
    out.roster = 'ok';
  }
  async function firstSetup(out) {
    for (const agent of service.agents().filter(a => a.connected && !(Number(a.grantExpiresAt) > now()))) {
      try {
        if (agent.features?.includes(CENTRAL_FEATURE)) {
          await setup.automaticallyConnect(agent.id, async (id, { endpoint, code, connection }) => {
            const { status, data } = await call(`/agents/${encodeURIComponent(id)}/connect`, { endpoint, code, connection });
            if (status !== 200 || data?.status !== 'accepted') throw Object.assign(Error(data?.error ?? 'Connect not accepted'), { status });
            return data;
          });
          out.connected.push(agent.id);
        } else {
          const step = setup.install(agent);
          if (!step.due) continue;
          // A lost response can mean this invitation already went out. Do not generate a different invitation
          // for the same chat/message identity; the next installation window can issue a fresh attempt.
          await submit(agent.id, 'install', { code: step.invitation.code, day: step.day }, agent.features?.includes(ASYNC_FEATURE));
          out.prompted.push(agent.id);
        }
      } catch (error) { out.failed.push({ agentId: agent.id, step: 'setup', status: error.status ?? null }); log(`Work Items setup for agent ${agent.id} failed: ${error.message}`); }
    }
  }
  async function deliver(out) {
    for (const delivery of setup.deliveries()) {
      const [event] = delivery.events;
      try {
        const agent = service.agent(delivery.agentId);
        const receipt = await submit(delivery.agentId, 'assignment', { eventId: event.id, taskRef: event.task.ref }, agent?.features?.includes(ASYNC_FEATURE));
        await beforeAck(delivery, receipt);
        service.ack(event.id, receipt);
        out.delivered.push({ agentId: delivery.agentId, events: [event.id], streamId: receipt.streamId, messageId: receipt.messageId });
      } catch (error) { out.failed.push({ agentId: delivery.agentId, step: 'delivery', events: [event.id], status: error.status ?? null }); log(`Work Items delivery to agent ${delivery.agentId} failed: ${error.message}`); }
    }
  }
  let running;
  /** One pass; concurrent callers share it. Never throws. */
  function run() {
    return running ??= (async () => {
      const out = { roster: 'skipped', connected: [], prompted: [], delivered: [], failed: [] };
      try {
        await syncRoster(out);
        if (out.roster !== 'ok') return out;
        await firstSetup(out);
        for (const receipt of service.handoffs?.() ?? []) {
          try {
            const answer=await call(`/agents/${encodeURIComponent(receipt.agent)}/settled`,{eventId:receipt.event,streamId:receipt.stream});
            if(answer.status===200 && answer.data?.settled===true)service.settled(receipt);
          } catch { log('Assignment state unavailable; retaining evidence for next sync'); }
        }
        service.supervise?.();
        await deliver(out);
      } catch (error) { out.error = error.message; log(`Work Items sync failed: ${error.message}`); }
      return out;
    })().finally(() => { running = undefined; });
  }
  return { run };
}

/** Periodic sync; `stop()` waits for an in-flight pass. */
export function startMachineSync(options, { intervalMs = 60000 } = {}) {
  const sync = createMachineSync(options);
  let current = sync.run(), stopped = false;
  const timer = setInterval(() => { if (!stopped) current = sync.run(); }, intervalMs); timer.unref?.();
  return { run: () => (current = sync.run()), async stop() { stopped = true; clearInterval(timer); await current; } };
}
