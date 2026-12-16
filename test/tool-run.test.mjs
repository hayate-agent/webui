import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToolRun } from '../pi-adapter/tool-run.mjs';

const start = (name, id, args) => ({ type: 'tool_execution_start', toolName: name, toolCallId: id, args });
const end = (name, id, isError = false) => ({ type: 'tool_execution_end', toolName: name, toolCallId: id, isError });

test('a turn lists its tool calls with a short hint and the right state; the end of the turn leaves nothing running', () => {
  const run = createToolRun();
  assert.equal(run.record('s'), undefined, 'a session without a call has no run');
  run.note('s', { type: 'agent_start' });
  run.note('s', start('read', 'a', { path: '/work/src/parser.ts', offset: 3 })); run.note('s', end('read', 'a'));
  run.note('s', start('bash', 'b', { command: 'npm\n   test' }));
  run.note('s', start('edit', 'c', {})); run.note('s', end('edit', 'c', true));
  let record = run.record('s');
  assert.equal(record.state, 'active'); assert.equal(record.source, 'turn');
  assert.deepEqual(record.tasks.map(task => [task.label, task.state]), [['read: /work/src/parser.ts', 'completed'], ['bash: npm test', 'running'], ['edit', 'failed']]);
  run.note('s', { type: 'agent_settled' });
  record = run.record('s');
  assert.equal(record.state, 'returned'); assert.deepEqual(record.tasks.map(task => task.state), ['completed', 'completed', 'failed'], 'a call without an end event is not left spinning');
  run.note('s', { type: 'agent_start' });
  assert.equal(run.record('s'), undefined, 'the next turn starts with an empty list');
  run.note('s', start('grep', 'g', { pattern: 'x' }));
  assert.deepEqual(run.record('s').tasks.map(task => task.label), ['grep: x']);
});

test('a call that arrives after the turn ended starts a new run (a session whose agent_start was missed)', () => {
  const run = createToolRun();
  run.note('s', start('bash', 'a', { command: 'one' })); run.note('s', { type: 'agent_settled' });
  run.note('s', start('bash', 'b', { command: 'two' }));
  assert.deepEqual(run.record('s').tasks.map(task => task.label), ['bash: two']); assert.equal(run.record('s').state, 'active');
});

test('sessions do not mix, everything is bounded, hostile names and control characters are dropped', () => {
  const run = createToolRun();
  run.note('a', start('bash', '1', { command: 'a' })); run.note('b', start('read', '1', { path: 'b' }));
  assert.equal(run.record('a').tasks[0].label, 'bash: a'); assert.equal(run.record('b').tasks[0].label, 'read: b');
  for (let i = 0; i < 200; i++) run.note('a', start('tool' + i, 'c' + i, { q: 'y'.repeat(500) + '\u001b[31m' }));
  const record = run.record('a');
  assert.equal(record.tasks.length, 60); assert.equal(record.hiddenTasks, 0, 'all 60 kept calls are sent, so the detail can show them all');
  assert.equal(record.tasks.at(-1).label, 'tool199: ' + 'y'.repeat(80), 'a hint is at most 80 characters');
  assert.ok(!/[\u0000-\u001f]/.test(JSON.stringify(record.tasks.map(task => task.label)).replace(/\\u[0-9a-f]{4}/g, '')), 'control characters are removed');
  run.note('c', start('__proto__', 'x', {})); run.note('c', start('constructor', 'y', {}));
  assert.equal(run.record('c'), undefined, 'hostile names are ignored');
  for (let i = 0; i < 100; i++) run.note('s' + i, start('bash', '1', { command: 'x' }));
  let known = 0; for (let i = 0; i < 100; i++) if (run.record('s' + i)) known++;
  assert.ok(known <= 64, `at most 64 sessions are remembered (${known})`);
  run.forget('s99'); assert.equal(run.record('s99'), undefined);
});

// Through the real service: the `work` route of a live session lists the tool calls of its turn FIRST, then the planned work (todos, runs).
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPiService } from '../pi-adapter/service.mjs';

const toolRunHas = work => work.records.some(record => record.source === 'turn');
test('the work route of a live PI session lists the tool calls of its turn before the router/todo records', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'toolrun-')), progress = path.join(root, 'progress'), nativeId = '019f0000-bbbb-7ccc-8ddd-00000000000a';
  await mkdir(progress, { recursive: true }); await mkdir(path.join(root, 'sessions'), { recursive: true });
  await writeFile(path.join(progress, 'plan.json'), JSON.stringify({ id: 'plan', ownerSession: nativeId, updatedAt: new Date().toISOString(), state: 'returned', source: 'main', goal: 'The plan', tasks: [{ id: 't', label: 'A todo', state: 'pending' }] }));
  let fake;
  class Fake extends EventEmitter {
    constructor(options) { super(); this.cwd = options.cwd; this.id = nativeId; fake = this; }
    async ready() { return { sessionId: nativeId }; }
    async snapshot() { return { entries: [], leafId: null, busy: false, dialogs: [] }; }
    async command() { return {}; }
    async close() { this.emit('exit'); }
  }
  const service = await createPiService({ directory: root, roots: [root], sessionRoots: [path.join(root, 'sessions')], workDirectory: progress, makeRpc: options => new Fake(options) });
  t.after(async () => { await service.stop(); await rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${service.server.address().port}`, headers = { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' };
  const created = await (await fetch(origin + '/api/pi/sessions', { method: 'POST', headers, body: JSON.stringify({ cwd: root }) })).json();
  const work = () => fetch(`${origin}/api/pi/sessions/${created.id}/work`, { headers: { origin } }).then(r => r.json());
  assert.deepEqual((await work()).records.map(record => record.id), ['plan'], 'no call yet: only the planned work');
  fake.emit('event', { type: 'agent_start' });
  fake.emit('event', { type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b', args: { command: 'npm test' } });
  let body = await work();
  assert.deepEqual(body.records.map(record => record.id), ['tools', 'plan'], 'the turn\'s calls come first');
  assert.deepEqual(body.records[0].tasks.map(task => [task.label, task.state]), [['bash: npm test', 'running']]); assert.equal(body.records[0].state, 'active');
  // The detail of ONE step: what it was asked and what it answered (the chat itself no longer shows tool output).
  fake.emit('event', { type: 'tool_execution_end', toolName: 'bash', toolCallId: 'b', isError: false, result: { content: [{ type: 'text', text: 'all 12 tests passed' }, { type: 'image', data: 'AAAA' }] } });
  const step = await (await fetch(`${origin}/api/pi/sessions/${created.id}/step?call=b`, { headers: { origin } })).json();
  assert.deepEqual(step, { id: 'b', label: 'bash: npm test', state: 'completed', input: 'npm test', output: 'all 12 tests passed', truncated: false });
  assert.equal((await fetch(`${origin}/api/pi/sessions/${created.id}/step?call=nope`, { headers: { origin } })).status, 404, 'an unknown step');
  assert.equal((await fetch(`${origin}/api/pi/sessions/does-not-exist/step?call=b`, { headers: { origin } })).status, 404, 'an unknown session');
  fake.emit('event', { type: 'message_end', message: { role: 'assistant', provider: 'homelab', model: 'gpt-6.1-sol', thinkingLevel: 'high', content: [] } });
  body = await work(); assert.deepEqual([body.records[0].model, body.records[0].reasoning], ['homelab/gpt-6.1-sol', 'high'], 'the Current turn head names model and reasoning');
  fake.emit('event', { type: 'agent_settled' });
  body = await work(); assert.equal(body.records[0].state, 'returned'); assert.equal(body.records[0].tasks[0].state, 'completed');
  // An EARLIER turn (the live record starts empty with each turn) is read from the session file the PI wrote.
  const docId = 'call_' + 'x'.repeat(86);
  const folder = path.join(root, 'sessions', '--proj--'); await mkdir(folder, { recursive: true });
  const row = (n, message) => JSON.stringify({ type: 'message', id: 'e' + n, parentId: n > 1 ? 'e' + (n - 1) : null, timestamp: '2026-11-17T00:00:0' + n + 'Z', message });
  await writeFile(path.join(folder, `2026-11-17T00-00-00-000Z_${nativeId}.jsonl`), [JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: await realpath(root), timestamp: '2026-11-17T00:00:00Z' }),
    row(1, { role: 'assistant', content: [{ type: 'toolCall', id: 'old1', name: 'bash', arguments: { command: 'git status' } }] }),
    row(2, { role: 'toolResult', toolCallId: 'old1', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'clean tree' }] }),
    row(3, { role: 'assistant', content: [{ type: 'toolCall', id: docId, name: 'write_plan_doc', arguments: { path: '.plans/test.md', content: '# Plan' + 'x'.repeat(8000) } }] }),
    row(4, { role: 'toolResult', toolCallId: docId, isError: false, content: [] })].join('\n'));
  const written = await (await fetch(`${origin}/api/pi/sessions/${created.id}/step?call=${docId}`, { headers: { origin } })).json();
  assert.deepEqual(written.document, { path: '.plans/test.md', text: '# Plan' + 'x'.repeat(8000) });
  fake.emit('event', { type: 'agent_start' });
  assert.equal(toolRunHas(await work()), false, 'the new turn starts with no calls of its own');
  const old = await (await fetch(`${origin}/api/pi/sessions/${created.id}/step?call=old1`, { headers: { origin } })).json();
  assert.deepEqual(old, { id: 'old1', label: 'bash: git status', state: 'completed', input: 'git status', output: 'clean tree', truncated: false }, 'an earlier turn answers from the file');
  assert.equal((await fetch(`${origin}/api/pi/sessions/${created.id}/step?call=never`, { headers: { origin } })).status, 404);
  // The same call of a SAVED session (listed from disk, no live process): a second session file, nobody runs it.
  const savedId = '019f0000-bbbb-7ccc-8ddd-0000000000b2';
  await writeFile(path.join(folder, `2026-11-16T00-00-00-000Z_${savedId}.jsonl`), [JSON.stringify({ type: 'session', version: 3, id: savedId, cwd: await realpath(root), timestamp: '2026-11-16T00:00:00Z' }),
    row(1, { role: 'assistant', content: [{ type: 'toolCall', id: 'old1', name: 'bash', arguments: { command: 'git status' } }] }),
    row(2, { role: 'toolResult', toolCallId: 'old1', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'saved tree' }] }),
    row(3, { role: 'assistant', content: 'a'.repeat(110000) + 'End' })].join('\n'));
  const listed = await (await fetch(origin + '/api/pi/sessions', { headers: { origin } })).json();
  const saved = (listed.sessions ?? listed).find(item => item.owner === 'disk' && item.nativeId === savedId);
  assert.ok(saved, 'the session file is listed as a saved session');
  const part = await (await fetch(`${origin}/api/pi/sessions/${saved.id}/around?message=e3&textOffset=110000`, { headers: { origin } })).json();
  assert.deepEqual(part, { messageId: 'e3', offset: 110000, chunk: 'End', done: true });
  assert.equal((await (await fetch(`${origin}/api/pi/sessions/${saved.id}/step?call=old1`, { headers: { origin } })).json()).output, 'saved tree', 'a saved session answers from ITS file');
});

const answer = (model, thinkingLevel, provider = 'homelab') => ({ type: 'message_end', message: { role: 'assistant', provider, model, ...(thinkingLevel ? { thinkingLevel } : {}) } });
test('the turn record names the model and reasoning of its newest answer; a switch mid-turn shows from then on; none before the first answer', () => {
  const runs = createToolRun();
  runs.note('s', { type: 'agent_start' }); runs.note('s', start('bash', 'a', { command: 'ls' }));
  assert.equal(runs.record('s').model, undefined, 'no answer yet: nothing invented');
  runs.note('s', answer('gpt-6.1-sol', 'high'));
  assert.deepEqual([runs.record('s').model, runs.record('s').reasoning], ['homelab/gpt-6.1-sol', 'high']);
  runs.note('s', answer('claude-x', undefined, 'anthropic'));
  assert.deepEqual([runs.record('s').model, runs.record('s').reasoning], ['anthropic/claude-x', undefined], 'a switch replaces both');
  runs.note('s', { type: 'message_end', message: { role: 'user', model: 'nope' } });
  runs.note('s', { type: 'message_end', message: { role: 'toolResult' } });
  assert.equal(runs.record('s').model, 'anthropic/claude-x', 'only assistant answers name the model');
  runs.note('s', { type: 'agent_settled' }); runs.note('s', answer('late', 'low'));
  assert.equal(runs.record('s').model, 'anthropic/claude-x', 'a finished turn keeps its model');
  runs.note('s', { type: 'agent_start' }); runs.note('s', start('read', 'b', { path: 'x' }));
  assert.equal(runs.record('s').model, undefined, 'a new turn starts without the old model');
});

test('a step keeps what it was asked and answered, bounded; control characters are removed; a result without text is empty', () => {
  const runs = createToolRun();
  runs.note('s', { type: 'agent_start' });
  runs.note('s', { ...start('bash', 'a', { command: 'x'.repeat(9000) }) });
  runs.note('s', { ...end('bash', 'a'), result: { content: [{ type: 'text', text: 'ok\u0000\u001b[31mred\nline2' + 'y'.repeat(20000) }] } });
  const long = runs.step('s', 'a');
  assert.equal(long.input.length, 4000); assert.ok(long.output.length <= 12000 && long.truncated === true);
  assert.ok(!/[\u0000\u001b]/.test(long.output) && long.output.startsWith('ok[31mred\nline2'), 'control characters out, line breaks kept');
  runs.note('s', start('read', 'b', { path: 'a.png' })); runs.note('s', { ...end('read', 'b'), result: { content: [{ type: 'image', data: 'AAAA' }] } });
  assert.equal(runs.step('s', 'b').output, '');
  runs.note('s', start('bash', 'c', { command: 'ls' })); runs.note('s', { ...end('bash', 'c'), result: 'plain text' });
  assert.equal(runs.step('s', 'c').output, 'plain text');
  runs.note('s', start('bash', 'd', { command: 'sleep 9' }));
  assert.deepEqual([runs.step('s', 'd').state, runs.step('s', 'd').output], ['running', ''], 'a running step has no output yet');
  assert.equal(runs.step('s', 'zzz'), undefined); assert.equal(runs.step('other', 'a'), undefined);
  runs.note('s', { type: 'agent_start' }); assert.equal(runs.step('s', 'a'), undefined, 'a new turn starts with no steps');
});

test('a turn whose PI is gone (restart) shows no call as running forever', () => {
  const runs = createToolRun();
  runs.note('s', { type: 'agent_start' });
  runs.note('s', start('bash', 'a', { command: 'ls' }));
  assert.equal(runs.record('s').state, 'active');
  const lost = runs.record('s', { connected: false });
  assert.equal(lost.state, 'returned');
  assert.deepEqual(lost.tasks.map(task => task.state), ['failed'], 'an interrupted call is not "running"');
  assert.equal(runs.record('s').tasks[0].state, 'running', 'the stored call is untouched: a reconnect shows the live turn again');
});
