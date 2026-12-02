import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanTask, taskTitle, MAX_TASK } from '../dashboard/public/ui/dashboard/start-chat.js';
test('a task is a plain bounded non-empty string', () => {
  assert.equal(cleanTask('  Work on #1\r\nnow  '), 'Work on #1\nnow');
  for (const bad of ['', '   ', 5, null, undefined, {}, ['x'], 'x'.repeat(MAX_TASK + 1)]) assert.equal(cleanTask(bad), undefined, String(bad).slice(0, 10));
  assert.equal(cleanTask('x'.repeat(MAX_TASK)).length, MAX_TASK);
});
test('the title keeps the ticket number, drops markup and is short', () => {
  assert.equal(taskTitle('Work on ticket #59689: Airflow'), 'Work on ticket #59689: Airflow');
  assert.equal(taskTitle('## **Fix** `the` thing'), 'Fix the thing');
  assert.equal(taskTitle('\n\nSecond line first'), 'Second line first');
  assert.equal(taskTitle('x'.repeat(200)).length, 72); assert.ok(taskTitle('x'.repeat(200)).endsWith('…'));
  assert.equal(taskTitle('***'), 'Task'); assert.equal(taskTitle(''), 'Task');
});
