import test from 'node:test';
import assert from 'node:assert/strict';
import { executeSlash, isSlashCommand } from '../hermes-adapter/slash-command.mjs';

test('Hermes commands use native exec without a WebUI command allowlist', async () => {
 for (const text of ['/reload', '/goal resume', '/unknown-command', '/skill-name first\n  second']) {
  const calls = [];
  assert.equal(isSlashCommand(text), true);
  assert.deepEqual(await executeSlash(async (...args) => { calls.push(args); return { output: 'Native result' }; }, 's', text), { output: 'Native result' });
  assert.deepEqual(calls, [['slash.exec', { session_id: 's', command: text.slice(1) }]]);
 }
 assert.equal(isSlashCommand('/usr/local'), false);
});

test('only explicit not-owned refusal dispatches a skill; runtime errors never replay', async () => {
 const calls = [];
 const result = await executeSlash(async (method, params) => {
  calls.push([method, params]);
  if (method === 'slash.exec') throw Object.assign(Error('refused'), { code: 4018, nativeError: 'skill command: use command.dispatch for /work' });
  return { type: 'skill', name: 'work', message: 'Expanded skill' };
 }, 's', '/work first\n  second');
 assert.equal(result.type, 'skill');
 assert.deepEqual(calls[1], ['command.dispatch', { session_id: 's', name: 'work', arg: 'first\n  second' }]);
 for (const error of [Error('timeout'), Object.assign(Error('failed'), { code: 5030 }), Object.assign(Error('refused'), { code: 4018, nativeError: 'no previous user message' })]) {
  let count = 0;
  await assert.rejects(executeSlash(async () => { count++; throw error; }, 's', '/undo'));
  assert.equal(count, 1);
 }
});
