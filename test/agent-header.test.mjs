import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecyclePresentation, setText } from '../dashboard/public/agent-header.js';
import { failedSnapshot, keepKnown } from '../dashboard/public/agent-discovery.js';

test('header presents loaded Core, revision changes, restart and update facts', () => {
  const state = { core: { version: '1', revision: 'new' }, startedAt: 2000, state: 'running' };
  assert.equal(lifecyclePresentation(state).label, 'Core 1');
  state.previous = { version: '1', revision: 'new' };
  assert.equal(lifecyclePresentation(state).label, 'Core 1 · Restarted');
  state.previous.revision = 'old';
  assert.equal(lifecyclePresentation(state).label, 'Core 1 · Updated');
  state.update = { phase: 'preparing' };
  assert.equal(lifecyclePresentation(state).label, 'Core 1 · Updating');
  state.state = 'restarting';
  assert.equal(lifecyclePresentation(state).label, 'Core 1 · Restarting');
  assert.deepEqual(lifecyclePresentation(), { label: '', detail: '' });
  assert.match(lifecyclePresentation(state).detail, /new/);
});
test('unchanged text is not replaced on poll; host metadata survives discovery failure', () => {
  let writes = 0, value = 'Peter';
  const element = { get textContent() { return value; }, set textContent(text) { writes++; value = text; } };
  for (let i=0;i<100;i++) setText(element, 'Peter');
  assert.equal(writes, 0); setText(element, 'Paul'); assert.equal(writes, 1);
  const previous = { lifecycle: { core: { version: '1' } }, streams: [] };
  assert.deepEqual(failedSnapshot(previous).lifecycle, previous.lifecycle);
  assert.deepEqual(keepKnown(previous, { streams: [] }).lifecycle, previous.lifecycle);
});
