import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RpcOwner } from '../pi-adapter/rpc-owner.mjs';

// Stand-ins for `pi --mode rpc` that are in the middle of a turn: one ends when told, one ignores stdin closing and abort completely.
async function fixture(directory, name, body) { const file = path.join(directory, name); await writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return file; }
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('close aborts a running turn and ends PI; a PI that ignores abort and a closed stdin is killed - nothing is left running', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-owner-close-'));
  try {
    const polite = await fixture(directory, 'polite', `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const c = JSON.parse(line);
        if (c.type === 'get_state') console.log(JSON.stringify({ type: 'response', id: c.id, success: true, data: { sessionId: 's', isStreaming: true } }));
        if (c.type === 'abort') process.exit(0); });
      console.log(JSON.stringify({ type: 'agent_start' })); setInterval(() => {}, 1000);`);
    const stubborn = await fixture(directory, 'stubborn', `
      process.on('SIGTERM', () => {}); process.stdin.on('data', () => {}); process.stdin.on('end', () => {});
      console.log(JSON.stringify({ type: 'agent_start' })); setInterval(() => {}, 1000);`);
    for (const executable of [polite, stubborn]) {
      const owner = new RpcOwner({ cwd: directory, executable, shutdownTimeoutMs: 500 });
      const pid = owner.child.pid; owner.busy = true; // in the middle of a turn
      assert.ok(alive(pid));
      const started = Date.now();
      await owner.close({ abort: true });
      assert.equal(alive(pid), false, `${path.basename(executable)}: the process is gone`);
      assert.ok(Date.now() - started < 12000, 'and it does not take forever');
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an operator close upgrades a polite close that is already under way (a reload, a release) when PI ignores the closed stdin', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-owner-upgrade-'));
  try {
    const stubborn = await fixture(directory, 'stubborn', `
      process.on('SIGTERM', () => {}); process.stdin.on('data', () => {}); process.stdin.on('end', () => {});
      console.log(JSON.stringify({ type: 'agent_start' })); setInterval(() => {}, 1000);`);
    const owner = new RpcOwner({ cwd: directory, executable: stubborn, shutdownTimeoutMs: 30000 });
    const pid = owner.child.pid;
    const polite = owner.close(); // e.g. a legacy reload: closes stdin and waits up to 30 s for the exit
    polite.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(alive(pid), 'the polite close has not ended it');
    const started = Date.now();
    await owner.close({ abort: true });
    assert.equal(alive(pid), false, 'the operator close joined the polite one and ended the process');
    assert.ok(Date.now() - started < 12000);
    await polite;
  } finally { await rm(directory, { recursive: true, force: true }); }
});
