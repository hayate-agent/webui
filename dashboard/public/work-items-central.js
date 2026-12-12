// Dashboard side of the central Work Items service (server/work-items), the WebUI -> agent direction over AgentLink:
// - an agent without a live Work Items connection to THIS WebUI is connected the way the operator would do it:
//   connectors that announce `work-items-central-v1` (PI, Hermes) redeem an enrollment code themselves (AgentLink action
//   `work-items-central`); every other agent (Hayate) gets the install/run step as a chat, at most once a day per agent;
// - new assignments are pushed to the assigned agent as a chat and acknowledged only after the agent accepted it.
// Every call is injected, so this runs unchanged in tests. Returns a summary; never throws for a single agent.
export const STATUS_ROUTE = '/api/work-items/v1/status';
const ROUTE = '/api/work-items/v1';

/** Agents require UUIDs for chat-creation and message identities: a stable key always maps to the same UUID.
 * AgentLink accepts only the v4 layout for stream-create idempotency keys (plugins agent-link/websocket-client.mjs),
 * so the hash is formatted as v4 (version nibble 4, RFC variant). */
export async function stableUuid(key, salt = '') {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}\n${key}`))).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * @param request   dashboard request(url, body?) to the WebUI backend
 * @param connect   (agentId, input) => AgentLink request `messages` / `work-items-central` (connector agents)
 * @param featuresOf agentId => features the dashboard discovered for that agent (connectors announce work-items-central-v1 there)
 * @param openChat  (agentId, { title, text, key }) => posts text as a new chat in that agent; `key` is stable per prompt
 *                  (idempotency key of the chat and its message), so a retry after a lost receipt opens no second chat
 */
export async function syncCentralWorkItems({ request, connect, openChat, featuresOf = () => undefined }) {
  let status;
  try { status = await request(STATUS_ROUTE); }
  catch (error) { if ([404, 503].includes(error.status)) return { available: false }; throw error; }
  const out = { available: true, connection: status.connection, connected: [], prompted: [], delivered: [], failed: [] };
  for (const agent of status.agents ?? []) {
    if (agent.connected) continue;
    try {
      if (agent.push || featuresOf(agent.id)?.includes('work-items-central-v1')) {
        const enrollment = await request(`${ROUTE}/agents/${encodeURIComponent(agent.id)}/enrollment`, {});
        await connect(agent.id, { action: 'work-items-central', operation: 'connect', endpoint: enrollment.endpoint, code: enrollment.code, connection: enrollment.connection });
        out.connected.push(agent.id);
      } else {
        const step = await request(`${ROUTE}/agents/${encodeURIComponent(agent.id)}/install`, {});
        if (step.due) {
          try { await openChat(agent.id, { title: step.title, text: step.prompt, key: `wi-install-${status.connection}-${agent.id}-${new Date().toISOString().slice(0, 10)}` }); }
          catch (error) { await request(`${ROUTE}/agents/${encodeURIComponent(agent.id)}/install`, { failed: true }).catch(() => {}); throw error; }
          out.prompted.push(agent.id);
        }
      }
    } catch { out.failed.push(agent.id); }
  }
  const { deliveries = [] } = await request(`${ROUTE}/deliveries`);
  for (const delivery of deliveries) {
    try {
      const ids = delivery.events.map(event => event.id);
      await openChat(delivery.agentId, { title: delivery.title, text: delivery.prompt, key: `wi-assign-${status.connection}-${delivery.agentId}-${ids[0]}-${ids.at(-1)}-${ids.length}` });
      await request(`${ROUTE}/deliveries`, { delivered: ids });
      out.delivered.push(delivery.agentId);
    } catch { out.failed.push(delivery.agentId); }
  }
  return out;
}
