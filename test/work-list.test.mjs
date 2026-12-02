import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readWork, projectRecord } from '../pi-adapter/work-list.mjs';

const NOW = Date.parse('2026-12-01T20:00:00Z');
const record = (id, extra = {}) => ({ id, ownerSession: 'sess-1', updatedAt: new Date(NOW - 1000).toISOString(), state: 'running', source: 'main', tasks: [{ id: 't', label: 'work', state: 'running', model: 'm', reasoning: 'high' }], ...extra });
const fresh = { live: true, ownerHost: 'h', ownerPid: 42, heartbeatAt: new Date(NOW - 2000).toISOString() };
const options = { now: NOW, host: 'h', alive: pid => pid === 42 };

test('a record is active only with a fresh heartbeat of a living process on this host', () => {
  assert.equal(projectRecord(record('a', fresh), options).state, 'active');
  assert.equal(projectRecord(record('a', { ...fresh, heartbeatAt: new Date(NOW - 9000).toISOString() }), options).state, 'open', 'stale heartbeat');
  assert.equal(projectRecord(record('a', { ...fresh, ownerPid: 7 }), options).state, 'open', 'process gone');
  assert.equal(projectRecord(record('a', { ...fresh, ownerHost: 'other' }), options).state, 'open', 'other host');
  assert.equal(projectRecord(record('a', { ...fresh, live: false }), options).state, 'open');
  assert.equal(projectRecord(record('a', { state: 'returned' }), options).state, 'returned');
});

test('only the records of the asked session are returned, running first, bounded and sanitised', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'work-'));
  try {
    const put = (r) => writeFile(path.join(directory, `${r.id}.json`), JSON.stringify(r));
    await put(record('old', { state: 'returned', updatedAt: new Date(NOW - 50000).toISOString() }));
    await put(record('live', fresh));
    await put(record('other', { ownerSession: 'sess-2' }));
    await put(record('long', { state: 'returned', tasks: Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, label: 'x'.repeat(900) + '\u001b[31m', state: i ? 'weird' : 'pending' })) }));
    await writeFile(path.join(directory, 'broken.json'), '{"id":');
    await writeFile(path.join(directory, 'mismatch.json'), JSON.stringify(record('different')));
    const { records, total } = await readWork('sess-1', { directory, ...options });
    assert.deepEqual(records.map(r => r.id).sort(), ['live', 'long', 'old'], 'foreign, broken and mismatching files are ignored');
    assert.equal(total, 3); assert.equal(records[0].id, 'live', 'the running record comes first');
    const long = records.find(r => r.id === 'long');
    assert.equal(long.tasks.length, 30); assert.equal(long.hiddenTasks, 10); assert.ok(long.tasks[0].label.length <= 300);
    assert.ok(!/[\u0000-\u001f]/.test(long.tasks[0].label), 'control characters are removed'); assert.equal(long.tasks[1].state, 'pending', 'unknown states become pending');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a directory that cannot be read is an error, not "no work"', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'work-file-'));
  try {
    await writeFile(path.join(base, 'not-a-dir'), 'x');   // readdir fails with ENOTDIR: the progress directory is unreadable
    await assert.rejects(readWork('sess-1', { directory: path.join(base, 'not-a-dir') }), /ENOTDIR/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('an invalid session id, a missing directory and a symlinked directory give an empty list', async () => {
  assert.deepEqual(await readWork('../etc', { directory: '/nonexistent' }), { records: [], total: 0 });
  assert.deepEqual(await readWork('sess-1', { directory: '/nonexistent-dir' }), { records: [], total: 0 });
  const base = await mkdtemp(path.join(os.tmpdir(), 'work-link-'));
  try {
    await mkdir(path.join(base, 'real')); await writeFile(path.join(base, 'real', 'a.json'), JSON.stringify(record('a')));
    await symlink(path.join(base, 'real'), path.join(base, 'link'));
    assert.deepEqual(await readWork('sess-1', { directory: path.join(base, 'link'), ...options }), { records: [], total: 0 });
    assert.equal((await readWork('sess-1', { directory: path.join(base, 'real'), ...options })).records.length, 1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('only the newest files are opened: hundreds of old records do not make a read slow', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'work-many-'));
  try {
    for (let i = 0; i < 450; i++) await writeFile(path.join(directory, `r${i}.json`), JSON.stringify(record('r' + i, { state: 'returned' })));
    const { total } = await readWork('sess-1', { directory, ...options });
    assert.ok(total <= 400, `at most 400 files are opened, got ${total}`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the adapter serves the work of a disk session and of a live one, and nothing for an unknown id', async () => {
  const { createPiService } = await import('../pi-adapter/service.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'work-svc-')), work = path.join(root, 'work'), sessions = path.join(root, 'sessions');
  await mkdir(work); await mkdir(path.join(sessions, 'p'), { recursive: true });
  const nativeId = '019f0000-aaaa-7bbb-8ccc-000000000001';
  try {
    await writeFile(path.join(sessions, 'p', `2026-12-01T10-00-00-000Z_${nativeId}.jsonl`), JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd: root }) + '\n');
    await writeFile(path.join(work, 'w1.json'), JSON.stringify({ ...record('w1', { ownerSession: nativeId, state: 'returned' }) }));
    await writeFile(path.join(work, 'w2.json'), JSON.stringify({ ...record('w2', { ownerSession: 'someone-else' }) }));
    const service = await createPiService({ directory: root, roots: [root], sessionRoots: [sessions], workDirectory: work });
    const origin = `http://127.0.0.1:${service.server.address().port}`, get = route => fetch(origin + route, { headers: { origin } });
    try {
      const list = await (await get('/api/pi/sessions')).json();
      const disk = list.sessions.find(item => item.nativeId === nativeId);
      const body = await (await get(`/api/pi/sessions/${disk.id}/work`)).json();
      assert.deepEqual(body.records.map(item => item.id), ['w1'], 'only the records owned by this session');
      assert.deepEqual(await (await get('/api/pi/sessions/disk_00000000000000000000000000000000/work')).json(), { records: [], total: 0 });
      // A session id the adapter does not know must not reach the records, even when the id happens to be a native id with work.
      assert.deepEqual(await (await get('/api/pi/sessions/' + nativeId + '/work')).json(), { records: [], total: 0 }, 'a native id is not a catalog id');
      assert.equal((await fetch(origin + '/api/pi/sessions/' + disk.id + '/work', { headers: { origin: 'http://evil.test' } })).status, 403, 'a foreign origin is refused like every other PI route');
    } finally { await service.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the running turn and the router\'s main record of it are ONE card; finished and subagent records are untouched', async () => {
  const { joinTurn } = await import('../pi-adapter/work-list.mjs');
  const turn = { id: 'tools', source: 'turn', state: 'active', updatedAt: 9, hiddenTasks: 1, tasks: [{ id: 'c1', label: 'bash: ls', state: 'completed' }, { id: 'c2', label: 'edit: a', state: 'running' }] };
  const main = { id: 'm', source: 'main', state: 'active', goal: 'Fix it', updatedAt: 8, hiddenTasks: 2, tasks: [{ id: 'p1', label: 'Plan', state: 'completed' }, { id: 'c1', label: 'dup', state: 'completed' }, { id: 'ph', label: 'Main: active run (not overall task completion)', state: 'running' }] };
  const sub = { id: 's', source: 'subagent', state: 'active', updatedAt: 7, hiddenTasks: 0, tasks: [] };
  const old = { id: 'o', source: 'main', state: 'returned', updatedAt: 1, hiddenTasks: 0, tasks: [] };
  const joined = joinTurn(turn, [main, sub, old]);
  assert.deepEqual(joined.map(record => record.id), ['tools', 's', 'o'], 'one main card, the subagent and the old run stay');
  assert.equal(joined[0].goal, 'Fix it'); assert.deepEqual(joined[0].tasks.map(task => task.id), ['p1', 'c1', 'c2'], 'planned steps first, a call is not listed twice, the router placeholder is no step'); assert.equal(joined[0].hiddenTasks, 3);
  assert.deepEqual(joinTurn(turn, [old, sub]).map(record => record.id), ['tools', 'o', 's'], 'no active main record: nothing to join');
  assert.deepEqual(joinTurn({ ...turn, state: 'returned' }, [main]).map(record => record.id), ['tools', 'm'], 'a finished turn is not joined to a later active run');
  assert.deepEqual(joinTurn(undefined, [main]), [main]);
});
