import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parallelActivity } from '../dashboard/public/work-order.js';
test('parallel header counts distinct live dispatches only', () => {
  const a = { source: 'worker', state: 'active', dispatchId: 'a' }, b = { ...a, dispatchId: 'b' };
  assert.equal(parallelActivity([a,a,{...b,state:'queued'},{...b,backgroundJob:true}]), '');
  assert.equal(parallelActivity([a,b]), '2 parallel dispatches · 2 active workers');
});
