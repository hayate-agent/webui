import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeHistoryReader } from '../pi-adapter/native-history-reader.mjs';
import { stepFromRecords } from '../pi-adapter/tool-run.mjs';

// A step of an EARLIER turn (or of a saved session / restarted gateway) is read from the session file: the call and its result.
const id = '01a1eaa8-aaaa-bbbb-cccc-0000000000aa', cwd = '/work/proj';
const header = { type: 'session', version: 3, id, cwd, timestamp: '2026-11-17T00:00:00Z' };
const record = (n, parentId, message) => JSON.stringify({ type: 'message', id: 'e' + n, parentId, timestamp: '2026-11-17T00:00:0' + n + 'Z', message });
const lines = [JSON.stringify(header),
  record(1, null, { role: 'user', content: 'run it' }),
  record(2, 'e1', { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 'call_A', name: 'bash', arguments: { command: 'npm test' } }] }),
  // Decoys that mention call_A only in passing (another call's record, a reference field): they must not be taken for its call or result.
  record(20, 'e2', { role: 'assistant', content: [{ type: 'toolCall', id: 'call_Z', name: 'bash', arguments: { command: 'echo z', note: 'call_A' } }] }),
  record(21, 'e20', { role: 'toolResult', toolCallId: 'call_Z', toolName: 'bash', isError: false, details: { ref: 'call_A' }, content: [{ type: 'text', text: 'Z-out' }] }),
  record(3, 'e2', { role: 'toolResult', toolCallId: 'call_A', toolName: 'bash', isError: false, content: [{ type: 'text', text: '12 passed\nline' }] }),
  record(4, 'e3', { role: 'assistant', content: [{ type: 'toolCall', id: 'call_B', name: 'read', arguments: { path: 'a.txt' } }] }),
  record(5, 'e4', { role: 'toolResult', toolCallId: 'call_B', toolName: 'read', isError: true, content: [{ type: 'text', text: 'ENOENT' }] }),
  // Two calls in ONE answer; their results arrive in the other order: each call gets ITS result.
  record(7, 'e5', { role: 'assistant', content: [{ type: 'toolCall', id: 'call_C', name: 'bash', arguments: { command: 'echo c' } }, { type: 'toolCall', id: 'call_D', name: 'bash', arguments: { command: 'echo d' } }] }),
  record(8, 'e7', { role: 'toolResult', toolCallId: 'call_D', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'D-out' }] }),
  record(9, 'e8', { role: 'toolResult', toolCallId: 'call_C', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'C-out' }] }),
  record(6, 'e5', { role: 'assistant', content: [{ type: 'text', text: 'the id "call_A" is mentioned in prose, not a call' }] }),
  '{"partial":'];
test('a step of an earlier turn is found in the session file by its call id', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'step-saved-')); const dir = path.join(base, '--proj--'); await mkdir(dir);
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(dir, `2026-11-17T00-00-00-000Z_${id}.jsonl`); await writeFile(file, lines.join('\n'));
  const reader = new NativeHistoryReader([base]);
  const a = stepFromRecords(await reader.toolStep(id, cwd, 'call_A'));
  assert.deepEqual({ ...a, id: 'call_A' }, { id: 'call_A', label: 'bash: npm test', state: 'completed', input: 'npm test', output: '12 passed\nline', truncated: false });
  const b = stepFromRecords(await reader.toolStep(id, cwd, 'call_B'));
  assert.deepEqual([b.state, b.output, b.label], ['failed', 'ENOENT', 'read: a.txt']);
  assert.deepEqual([(stepFromRecords(await reader.toolStep(id, cwd, 'call_C'))).output, (stepFromRecords(await reader.toolStep(id, cwd, 'call_D'))).output, (stepFromRecords(await reader.toolStep(id, cwd, 'call_C'))).label], ['C-out', 'D-out', 'bash: echo c'], 'each call gets its own result');
  assert.equal(await reader.toolStep(id, cwd, 'call_nope'), undefined, 'an unknown call');
  assert.equal(await reader.toolStep(id, '/somewhere/else', 'call_A'), undefined, 'the header (working folder) must match');
  assert.equal(await reader.toolStep('01a1eaa8-other', cwd, 'call_A'), undefined, 'another session is not found');
  for (const bad of [undefined, '', 5, 'x'.repeat(201)]) assert.equal(await reader.toolStep(id, cwd, bad), undefined, String(bad).slice(0, 5));
  assert.equal(stepFromRecords(undefined), undefined); assert.equal(stepFromRecords({}), undefined);
  assert.equal(stepFromRecords({ call: { name: 'bash', arguments: { command: 'sleep' } } }).state, 'running', 'a call without a result yet is running');
});
test('only files inside the configured root are read (a symlink out is ignored)', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'step-root-')), outside = await mkdtemp(path.join(os.tmpdir(), 'step-out-')); const dir = path.join(base, '--proj--'); await mkdir(dir);
  t.after(async () => { await rm(base, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  await writeFile(path.join(outside, `x_${id}.jsonl`), lines.join('\n')); await symlink(path.join(outside, `x_${id}.jsonl`), path.join(dir, `x_${id}.jsonl`));
  assert.equal(await new NativeHistoryReader([base]).toolStep(id, cwd, 'call_A'), undefined);
});
