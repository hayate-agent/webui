// Dashboard side of the central Work Items service (server/work-items), the WebUI -> agent direction over AgentLink:
// Fallback when no server-side sync is configured: native setup via the backend; one stable chat identity per
// assignment event. Acknowledge only after the target accepted the message.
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
 * @param featuresOf agentId => features the dashboard discovered for that agent (connectors announce work-items-central-v1 there)
 * @param openChat  (agentId, { title, text, key }) => posts text as a new chat in that agent; `key` is stable per prompt
 *                  (idempotency key of the chat and its message), so a retry after a lost receipt opens no second chat
 */
export async function syncCentralWorkItems({ request, openChat, featuresOf = () => undefined }) {
  let status;
  try { status = await request(STATUS_ROUTE); }
  catch (error) { if (error.status === 404) return { available: false }; throw error; }
  const out = { available: true, connection: status.connection, connected: [], delivered: [], failed: [] };
  if (status.decisions?.length) out.decisionCount = status.decisions.length;
  if (status.machineSync === true) return out;
  for (const agent of status.agents ?? []) {
    if (agent.connected || !(agent.push || featuresOf(agent.id)?.includes('work-items-central-v1'))) continue;
    try {
      const result = await request(`${ROUTE}/agents/${encodeURIComponent(agent.id)}/connect`, {});
      if (result?.connected !== true || result.connection !== status.connection) throw Error('Work Items setup was not confirmed');
      out.connected.push(agent.id);
    } catch { out.failed.push(agent.id); }
  }
  const { deliveries = [] } = await request(`${ROUTE}/deliveries`);
  for (const delivery of deliveries) {
    try {
      const ids = delivery.events.map(event => event.id);
      const [event]=delivery.events;
      const assignment=ids.length===1 && event.managed && featuresOf(delivery.agentId)?.includes('assignment-state-v2')
        ? {event:event.id,task:event.task.ref,...(event.requirement?{requirement:event.requirement}:{})} : undefined;
      const receipt=await openChat(delivery.agentId, { ...(assignment?{assignment}:{}),title: delivery.title, text: delivery.prompt, key: `wi-assign-${status.connection}-${delivery.agentId}-${ids.join('.')}` });
      await request(`${ROUTE}/deliveries`, { delivered: ids, ...(receipt?.streamId && ids.length===1 ? {receipt}: {}) });
      out.delivered.push(delivery.agentId);
    } catch { out.failed.push(delivery.agentId); }
  }
  return out;
}
