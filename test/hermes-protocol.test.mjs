import test from 'node:test';
import assert from 'node:assert/strict';
import { canBindSessions, canControlTurn, sessionBindingRequest, dialogAnswerRequest, captureDeliveryIntent, stopRequest, deliveryModeOptions, rejectUnsupportedIdle } from '../dashboard/public/agent-kind.js';
import { FEATURES, contains } from '../hermes-adapter/service.mjs';
import { RUN_FEATURES } from '../hermes-adapter/runs-service.mjs';
import { discoverAgent } from '../dashboard/public/agent-discovery.js';
import { createProjection } from '../hermes-adapter/projection.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
import { readFile } from 'node:fs/promises';

test('Hermes idle refusal is explained as not sent', async () => {
 const source = await readFile(new URL('../dashboard/public/resume-bar.js', import.meta.url), 'utf8');
 assert.match(source, /'idle-unsupported': 'Hermes cannot safely send when idle\. Nothing was sent/);
});
test('Hermes idle capability propagates through discovery, disables the choice and preserves an existing intent', async () => {
 for (const features of [FEATURES, RUN_FEATURES]) {
  const discovered = await discoverAgent(async (capability) => capability === 'streams' ? { streams: [], features } : { projects: [], features });
  assert.ok(discovered.features.includes('idle-delivery-unsupported-v1'));
  assert.equal(deliveryModeOptions(discovered.features).find(option => option.value === 'idle').disabled, true);
 }
 assert.equal(deliveryModeOptions(['turn-control-v1']).find(option => option.value === 'idle').disabled, false);
 const intent = captureDeliveryIntent(FEATURES, 'idle', { busy: true });
 assert.equal(intent.mode, 'idle');
 assert.throws(() => rejectUnsupportedIdle(FEATURES, intent.mode), /Nothing was sent/);
 assert.doesNotThrow(() => rejectUnsupportedIdle(FEATURES, 'followUp'));
});
test('Hermes uses neutral picker/dialog routes without PI identity; legacy PI remains compatible', () => {
 assert.equal(canBindSessions(FEATURES), true); assert.equal(canControlTurn(FEATURES), true); assert.ok(!FEATURES.some(f => f.startsWith('pi-')));
 assert.deepEqual(sessionBindingRequest(FEATURES, 'preview', { sessionId: 'native' }), ['messages', { action: 'sessions', operation: 'preview', sessionId: 'native' }]);
 const question = { id: 'approval', generation: 3 };
 assert.deepEqual(dialogAnswerRequest(FEATURES, 'native', question, { value: 'once' }), ['messages', { action: 'dialog-answer', streamId: 'native', id: 'approval', generation: 3, answer: { value: 'once' } }]);
 assert.deepEqual(sessionBindingRequest(['pi-chat-bindings'], 'list'), ['messages', { action: 'pi-chats', operation: 'list' }]);
 assert.equal(dialogAnswerRequest([], 's', question, { value: 'a' })[1].route, '/api/pi/sessions/s/dialog');
});
test('captured native delivery keeps steer and exact run when async work changes selection state', async () => {
 const features = ['session-bindings-v1', 'run-control-v1'];
 const conversation = { busy: true, controlRef: 'run_original' };
 const intent = captureDeliveryIntent(features, 'steer', conversation);
 await Promise.resolve(); conversation.busy = false; conversation.controlRef = 'run_next';
 assert.deepEqual(intent, { mode: 'steer', controlRef: 'run_original' });
 assert.deepEqual(stopRequest(features, 'session', intent.controlRef), ['messages', { action: 'stop', streamId: 'session', controlRef: 'run_original' }]);
 for (const mode of ['steer', 'followUp', 'idle', '']) {
  assert.equal(captureDeliveryIntent(features, mode, { busy: false }).mode, mode);
  assert.equal(captureDeliveryIntent(features, mode, { busy: true }).mode, mode);
 }
});
test('canonical generation is captured for steer/stop without changing Pi turn controls', () => {
 const features = ['session-bindings-v1', 'turn-control-v1', 'generation-control-v1'];
 const conversation = { busy: true, controlRef: 7 };
 const intent = captureDeliveryIntent(features, 'steer', conversation); conversation.controlRef = 8;
 assert.deepEqual(intent, { mode: 'steer', controlRef: 7 });
 assert.deepEqual(stopRequest(features, 's', intent.controlRef), ['messages', { action: 'stop', streamId: 's', controlRef: 7 }]);
 assert.deepEqual(stopRequest(['turn-control-v1'], 's', 7), ['messages', { action: 'stop', streamId: 's' }]);
});
test('Hermes board keeps main without todos, deduplicates replay and never claims absent workers completed', () => {
 let clock = 100; const log = createEventLog(); const projection = createProjection(log, { now: () => clock });
 projection.snapshot('s', { replay_epoch: 'e', last_sequence: 0, info: {}, running: true });
 assert.equal(projection.work('s').records[0].source, 'main'); assert.deepEqual(projection.work('s').records[0].tasks, []);
 const ev = { session_id: 's', replay_epoch: 'e', seq: 1, type: 'subagent.start', payload: { subagent_id: 'c', goal: 'check' } };
 assert.equal(projection.event(ev), true); clock = 900; assert.equal(projection.event(ev), false); assert.equal(projection.work('s').records[1].updatedAt, 100);
 projection.roster('s', []); assert.equal(projection.work('s').records[1].state, 'open');
 assert.equal(projection.event({ ...ev, seq: 3 }), 'gap');
 projection.disconnect(); assert.match(projection.work('s').records[0].runtime, /disconnected/);
 for (let batch = 0; batch < 5; batch++) projection.roster('s', Array.from({ length: 30 }, (_, i) => ({ subagent_id: `${batch}-${i}`, goal: 'bounded', status: 'running' })));
 assert.equal(projection.get('s').children.size, 30); assert.ok(projection.work('s').records.slice(1).every(row => row.id.startsWith('4-')));
});
test('Hermes directory containment accepts filesystem roots but rejects sibling prefixes', () => {
 assert.equal(contains('/', '/Users/example'), true); assert.equal(contains('/work', '/work/project'), true);
 assert.equal(contains('/work', '/work-other'), false); assert.equal(contains('/work', '/elsewhere'), false);
});
