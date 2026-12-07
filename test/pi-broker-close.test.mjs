import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBroker } from '../pi-adapter/rpc-broker.mjs';

// A stand-in for `pi --mode rpc` that reports a turn in progress and ends on abort or when stdin closes.
const FAKE_PI = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => { const c = JSON.parse(line);
  const state = { sessionId: 'fake-session', sessionFile: process.env.FAKE_FILE, isStreaming: true, isCompacting: false, pendingMessageCount: 0, model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' };
  if (c.type === 'get_state') console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: state }));
  else if (c.type === 'abort') process.exit(0);
  else console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: {} })); });
lines.on('close', () => process.exit(0));
`;

async function withBroker(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-broker-')); await chmod(directory, 0o700); await mkdir(path.join(directory, 'rpc'), { mode: 0o700 });
  const exe = path.join(directory, 'fake-pi'); await writeFile(exe, FAKE_PI, { mode: 0o700 });
  process.env.FAKE_FILE = path.join(directory, 's.jsonl');
  const key = 'a'.repeat(16);
  await writeFile(path.join(directory, 'rpc', key + '.json'), JSON.stringify({ version: 1, key, id: 'starting_' + key, cwd: directory, starting: true }), { mode: 0o600 });
  const { owner, cleanup } = await runBroker(directory, key, { cwd: directory, executable: exe });
  const peer = net.createConnection(path.join(directory, `.r${key}`)); peer.setEncoding('utf8');
  const waiting = new Map(); let buffer = '';
  peer.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); try { const r = JSON.parse(line); waiting.get(r.id)?.(r); } catch { /* event */ } } });
  let n = 0; const ask = (type, data) => new Promise((resolve, reject) => { const id = `r${++n}`; setTimeout(() => reject(Error(`no answer to ${type}`)), 5000).unref(); waiting.set(id, resolve); peer.write(JSON.stringify({ type, id, data }) + '\n'); });
  try { await run({ owner, ask }); } finally { peer.destroy(); try { await owner.close({ abort: true }); } catch { /* already gone */ } await cleanup().catch(() => {}); await rm(directory, { recursive: true, force: true }); }
}

test('broker close: a release (no abort) never cuts off a running turn, a close with abort ends it', async () => {
  await withBroker(async ({ owner, ask }) => {
    const refused = await ask('close'); assert.equal(refused.success, false, 'release while PI streams is refused');
    assert.equal(refused.reason, 'busy'); assert.ok(!owner.exited, 'and PI keeps running');
    const exited = new Promise(resolve => owner.once('exit', resolve));
    const answer = ask('close', { abort: true }).catch(() => undefined); await exited; await Promise.race([answer, new Promise(resolve => setTimeout(resolve, 300))]);
    assert.ok(owner.exited, 'the operator closing the chat aborts the turn and ends PI');
  });
});

test('PersistentRpc.close({ abort }) ends an unresponsive PI that never answers get_state, without relying on hello or the shared queue', async () => {
  const { PersistentRpc } = await import('../pi-adapter/persistent-rpc.mjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-abortclose-')); await chmod(directory, 0o700);
  // Answers get_state until the test creates the `hang` file, then ignores every command and SIGTERM; only SIGKILL (the owner's escalation) ends it.
  const exe = path.join(directory, 'hung-pi');
  await writeFile(exe, `#!${process.execPath}
process.on('SIGTERM', () => {}); const hang = ${JSON.stringify(path.join(directory, 'hang'))};
require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const c = JSON.parse(line);
  if (c.type === 'get_state' && !require('node:fs').existsSync(hang)) { console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: { sessionId: 'hung', sessionFile: ${JSON.stringify(path.join(directory, 's.jsonl'))}, isStreaming: true } })); } });
process.stdin.on('end', () => {}); setInterval(() => {}, 1000);`, { mode: 0o700 });
  const worker = new PersistentRpc({ directory, cwd: directory, executable: exe });
  try {
    await worker.ready();
    await writeFile(path.join(directory, 'hang'), '');
    const started = Date.now();
    await worker.close({ abort: true });
    assert.ok(worker.nativeExited, 'PI is gone');
    assert.ok(Date.now() - started < 15000, 'and it did not take forever');
  } finally { worker.detach(); await rm(directory, { recursive: true, force: true }); }
});

test('PersistentRpc.close({ abort }) also ends a chat whose broker is from before this version (ignores abort on close, refuses while busy)', async () => {
  const { PersistentRpc } = await import('../pi-adapter/persistent-rpc.mjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-oldbroker-')); await chmod(directory, 0o700);
  const exe = path.join(directory, 'turn-pi');
  writeFileSync(exe, `#!${process.execPath}
let streaming = true;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const c = JSON.parse(line);
  const state = { sessionId: 'old', sessionFile: ${JSON.stringify(path.join(directory, 's.jsonl'))}, isStreaming: streaming };
  if (c.type === 'abort') { streaming = false; console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: {} })); console.log(JSON.stringify({ type: 'agent_settled' })); return; }
  console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: c.type === 'get_state' ? state : {} })); })
  .on('close', () => process.exit(0)); setInterval(() => {}, 1000);`, { mode: 0o700 });
  // Start the OLD broker exactly as the gateway does (admission manifest first, then fork), then attach the current PersistentRpc to it.
  const oldPath = path.resolve(import.meta.dirname, 'fixtures/rpc-broker-before-abort-close.mjs');
  const { fork } = await import('node:child_process');
  const { recoverRpc } = await import('../pi-adapter/persistent-rpc.mjs');
  const key = 'b'.repeat(16); await mkdir(path.join(directory, 'rpc'), { mode: 0o700 });
  writeFileSync(path.join(directory, 'rpc', key + '.json'), JSON.stringify({ version: 1, key, id: 'starting_' + key, cwd: directory, starting: true }), { mode: 0o600 });
  let worker, child;
  try {
    child = fork(oldPath, [directory, key, JSON.stringify({ cwd: directory, executable: exe })], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', () => reject(Error('old broker exited'))); setTimeout(() => reject(Error('old broker not ready')), 10000).unref(); });
    child.disconnect(); child.unref();
    worker = (await recoverRpc(directory)).find(item => item.id === 'old'); assert.ok(worker, 'attached to the old broker');
    assert.equal((await worker.command('get_state')).isStreaming, true, 'a turn is running');
    await worker.close({ abort: true });
    assert.ok(worker.nativeExited, 'the old broker ended PI after the turn was stopped through the abort command');
  } finally { worker?.detach(); try { child?.kill('SIGKILL'); } catch { /* gone */ } await rm(directory, { recursive: true, force: true }); }
});
