import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backgroundJobCommand as command, canBackgroundJobs } from '../dashboard/public/background-job-command.js';

test('formats scoped job commands without shell interpretation', () => {
  assert.equal(command('run', { value: '  check "CI"\nthen report  ' }), '/jobs run check "CI"\nthen report');
  for (const action of ['pause', 'resume', 'stop']) assert.equal(command(action, { jobId: 'job:123' }), `/jobs ${action} job:123`);
  assert.equal(command('answer', { jobId: 'job:123', questionId: 'q-1', value: 'yes "please"' }), '/jobs answer job:123 q-1 yes "please"');
  assert.equal(command('steer', { jobId: 'job:123', value: 'use /tmp' }), '/jobs steer job:123 use /tmp');
});
test('negotiates local and relayed job capabilities', () => {
  assert.equal(canBackgroundJobs('local', { 'local-background-jobs-v1': 1 }), true);
  assert.equal(canBackgroundJobs('local', {}, ['background-jobs-v1']), true);
  assert.equal(canBackgroundJobs('peer', { 'local-background-jobs-v1': 1 }, []), false);
  assert.equal(canBackgroundJobs('peer', {}, ['background-jobs-v1']), true);
  assert.equal(canBackgroundJobs('local', {}, []), false);
});
test('rejects ambiguous IDs and empty text', () => {
  assert.throws(() => command('stop', { jobId: 'one two' }));
  assert.throws(() => command('answer', { jobId: 'one', questionId: 'q\n2', value: 'yes' }));
  assert.throws(() => command('run', { value: '  ' }));
});
