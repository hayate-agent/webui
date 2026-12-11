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
test('a dashboard task chat in the agent default folder sends no explicit folder, and a refusal is shown', async () => {
  const { readFile } = await import('node:fs/promises');
  const client = await readFile(new URL('../dashboard/public/workspace-client.js', import.meta.url), 'utf8');
  const start = client.slice(client.indexOf('async function startRemoteTaskChat'), client.indexOf('return true;', client.indexOf('async function startRemoteTaskChat')));
  // The agent refuses an EXPLICIT folder outside its shared roots (403); its own working directory needs none.
  assert.match(start, /sourceCwd !== await agentDefaultCwd\(agentId, features\)/);
  assert.match(start, /!sourceProject/);
  assert.match(start, /\.\.\.\(cwd \? \{ cwd \} : \{\}\)/);
  // Decided once per attempt: an uncertain create is retried with the same payload.
  assert.match(start, /if \(!\('cwd' in attempt\)\) attempt\.cwd = /);
  const wrapper = client.slice(client.indexOf('async function startTaskChat'), client.indexOf('async function startRemoteTaskChat'));
  assert.match(wrapper, /notice\(`The new chat could not be started: /);
});
