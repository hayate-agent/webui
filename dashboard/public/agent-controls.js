// What the operator can DO with an agent - stop its turn, start/stop/close its orders, list its orders, choose the model of a chat - decided
// in ONE place, for every agent: a relayed agent announces neutral features, the dashboard's own agent (`local`) announces the same things as
// `local-*` capabilities of its dashboard API. The rest of the client asks only `controls.canX` and calls `controls.x(...)`; it never asks
// which kind of agent this is. Only the transport differs (relay request vs the dashboard's own routes).
import { canControlTurn, stopRequest } from './agent-kind.js';

export const LOCAL = 'local';
const has = (features, name) => Array.isArray(features) && features.includes(name);

/** @param {{ featuresOf: (agentId: string) => string[]|undefined, capabilities: () => object, peerRequest: Function, request: Function }} env */
export function createAgentControls({ featuresOf, capabilities, peerRequest, request }) {
  const route = (streamId, rest = '') => `/api/workspace/streams/${encodeURIComponent(streamId)}${rest}`;
  // Compatibility only: protocol-capable own agents use the neutral feature set
  // and requests exactly like any other agent. No new local-* feature aliases.
  const local = agentId => agentId === LOCAL && capabilities()['local-agent-protocol-v1'] !== 1;
  return {
    canStop: agentId => local(agentId) ? capabilities()['local-turn-control-v1'] === 1 : canControlTurn(featuresOf(agentId)),
    stop: (agentId, streamId) => local(agentId) ? request(route(streamId, '/stop'), {}) : peerRequest(agentId, ...stopRequest(featuresOf(agentId), streamId)),
    canControlOrders: agentId => local(agentId) ? capabilities()['local-order-control-v1'] === 1 : has(featuresOf(agentId), 'order-control-v1'),
    controlOrder: (agentId, streamId, orderId, op) => local(agentId) ? request(route(streamId, `/orders/${encodeURIComponent(orderId)}`), { op }) : peerRequest(agentId, 'messages', { action: 'order', streamId, orderId, op }),
    canListOrders: agentId => local(agentId) ? capabilities()['local-orders-v1'] === 1 : has(featuresOf(agentId), 'orders-list-v1'),
    listOrders: agentId => local(agentId) ? request('/api/workspace/orders') : peerRequest(agentId, 'streams', { action: 'orders' }),
    canListAgentOsTasks: agentId => has(featuresOf(agentId), 'agentos-tasks-v1'),
    listAgentOsTasks: agentId => peerRequest(agentId, 'streams', { action: 'agentos-tasks' }),
    canListExternalOrders: agentId => has(featuresOf(agentId), 'external-mcp-orders-v1'),
    canManageHermesMcpServer: agentId => has(featuresOf(agentId), 'hermes-mcp-server-v1'),
    canManageAgentSettings: agentId => has(featuresOf(agentId), 'agent-settings-v1'),
    agentSettings: (agentId, input) => peerRequest(agentId, 'messages', { action: 'agent-settings', ...input }),
    hermesMcpServer: (agentId, operation) => peerRequest(agentId, operation === 'status' ? 'streams' : 'messages', { action: 'hermes-mcp-server', operation }),
    canManageExternalTools: agentId => has(featuresOf(agentId), 'external-mcp-tools-v1'),
    listExternalIdentities: agentId => peerRequest(agentId, 'streams', { action: 'external-mcp-tools' }),
    setExternalTools: (agentId, id, tools) => peerRequest(agentId, 'messages', { action: 'set-external-mcp-tools', id, tools }),
    listExternalOrders: agentId => peerRequest(agentId, 'streams', { action: 'external-mcp-orders' }),
    externalOrder: (agentId, id) => peerRequest(agentId, 'streams', { action: 'external-mcp-orders', id }),
    stopExternalOrder: (agentId, id) => peerRequest(agentId, 'messages', { action: 'stop-external-mcp-order', id }),
    releaseLegacyExternalResult: (agentId, id, summary) => peerRequest(agentId, 'messages', { action: 'release-external-mcp-result', id, summary }),
    canPickModel: agentId => local(agentId) ? capabilities()['local-model-v1'] === 1 : has(featuresOf(agentId), 'session-model-v1'),
    models: (agentId, streamId) => local(agentId) ? request(route(streamId, '/models')) : peerRequest(agentId, 'messages', { action: 'models', streamId }),
    chooseModel: (agentId, streamId, choice) => local(agentId) ? request(route(streamId, '/model'), choice) : peerRequest(agentId, 'messages', { action: 'model', streamId, ...choice }),
  };
}
