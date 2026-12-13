import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createAgentControls } from '../dashboard/public/agent-controls.js';

test('update restart settings are offered only to agents announcing agent-settings-v1 and use the neutral request', async () => {
  const calls = [];
  const controls = createAgentControls({
    featuresOf: id => id === 'raiden' ? ['agent-settings-v1'] : [],
    capabilities: () => ({}),
    peerRequest: async (agentId, capability, input) => { calls.push([agentId, capability, input]); return { updateIdleWaitSeconds: 120 }; },
    request: async () => { throw Error('not used'); },
  });
  assert.equal(controls.canManageAgentSettings('raiden'), true);
  assert.equal(controls.canManageAgentSettings('other'), false);
  assert.deepEqual(await controls.agentSettings('raiden', { operation: 'set', updateIdleWaitSeconds: 120 }), { updateIdleWaitSeconds: 120 });
  assert.deepEqual(calls, [['raiden', 'messages', { action: 'agent-settings', operation: 'set', updateIdleWaitSeconds: 120 }]]);
});

test('the agent menu wires the update restart dialog behind the feature check', async () => {
  const source = await readFile(new URL('../dashboard/public/workspace-client.js', import.meta.url), 'utf8');
  assert.match(source, /controls\.canManageAgentSettings\(agentId \?\? 'local'\) \? \[\['Update restart…', \(\) => updateRestartDialog\(/);
  assert.match(source, /updateIdleWaitSeconds: null/);
});
