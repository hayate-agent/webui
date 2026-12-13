import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkItemsService } from '../server/work-items/service.mjs';
import { memoryStorage, sqliteStorage } from '../server/work-items/storage.mjs';
import { workSession, openWakeStore } from '../pi-adapter/work-item-wake.mjs';
import { registerWorkItems } from '../pi-adapter/work-item-extension.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = createWorkItemsService({ instanceId: 'test-wake-instance', storage: memoryStorage() });
  service.syncAgents([{ id: 'pi', agentType: 'pi' }, { id: 'other' }]);
  const owner = { kind: 'agent', id: 'pi' },
    server = { connection: service.connection, url: 'https://example.test/api/work-items/v1/mcp' };
  writeFileSync(
    path.join(dir, 'mcp.json'),
    JSON.stringify({ mcpServers: { ['work-items-' + server.connection]: { url: server.url } } }),
  );
  const call = async (_, name, args) => {
    const r = await service.tool(owner, name, args);
    if (!r.ok) throw Error(r.error.code);
    return r;
  };
  return { dir, service, server, owner, call };
}
const record = {
  id: 'p1',
  ownerSession: 'first',
  goal: 'private goal',
  source: 'main',
  tasks: [{ state: 'running', label: 'private path' }],
};
test('router_progress binds one self-owned item; handoff is not completion; no duplicate chat, no private text', async (t) => {
  const { dir, service, call, owner } = fixture(t);
  const handlers = {},
    ctx = { mode: 'rpc', cwd: dir, sessionManager: { getSessionId: () => 'first' }, isIdle: () => true };
  let tool;
  registerWorkItems({ on: (k, f) => (handlers[k] = f), registerTool: (t) => (tool = t) }, { dir, call });
  handlers.session_start({}, ctx);
  t.after(() => handlers.session_shutdown());
  const mirror = async (r) =>
    handlers.tool_result(
      { toolName: 'router_progress', input: { action: 'update' }, details: { record: r }, content: [] },
      ctx,
    );
  assert.match(JSON.stringify(await mirror(record)), /Central Work Item/);
  await mirror({ ...record, state: 'returned', tasks: [{ state: 'completed', label: 'secret' }] });
  const rows = (await service.tool(owner, 'list_tasks')).tasks;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].completed, false);
  assert.doesNotMatch(JSON.stringify(rows), /private|secret/);
  assert.match(rows[0].description, /completed: 1/);
  assert.equal(service.pending('pi').length, 0);
  const exec = (args) => tool.execute('call-id', args, undefined, undefined, ctx);
  assert.equal((await exec({ action: 'list_local' })).details.progress[0].ref, rows[0].ref);
  await exec({ action: 'complete', task: rows[0].ref });
  await mirror(record);
  assert.equal((await service.tool(owner, 'get_task', { task: rows[0].ref })).task.completed, true);
});
test('older central service recovers a lost create acknowledgement by marker, never creates a second task', async (t) => {
  const { dir, server, call, service, owner } = fixture(t);
  const db = openWakeStore(dir);
  t.after(() => db.close());
  let creates = 0;
  const api = async (s, op, args) => {
    const response = await call(s, op, args);
    if (op === 'describe_capabilities') response.actions = [];
    if (op === 'create_task') {
      creates++;
      throw Error('lost receipt');
    }
    return response;
  };
  const w = workSession({ db, server, session: 'a', cwd: dir, call: api, live: () => true });
  w.progress(record);
  await assert.rejects(w.sync(), /lost receipt/);
  await w.sync();
  const ref = w.list().progress[0].ref;
  assert.match(ref, /^task\./);
  w.progress(record);
  await w.sync();
  assert.equal(creates, 1);
  assert.equal((await service.tool(owner, 'list_tasks')).tasks.length, 1);
});
test('durable wake: restart, session/workspace isolation, idle boundary, duplicate and cancelled delivery', async (t) => {
  const { dir, server, call } = fixture(t);
  let now = 1000,
    idle = false;
  const messages = [];
  const task = (await call(server, 'create_task', { title: 'check' })).task.ref;
  let db = openWakeStore(dir);
  t.after(() => db.close());
  const current = (session = 'a', cwd = dir, notify = (m) => messages.push(m)) =>
    workSession({ db, server, call, session, cwd, now: () => now, live: (check) => !check || idle, notify });
  const args = { id: 'check', at: new Date(2000).toISOString(), task, next: 'verify exact run' };
  await current().schedule(args);
  await current().schedule(args);
  await assert.rejects(current().schedule({ ...args, next: 'changed' }), /conflict/);
  await assert.rejects(current().schedule({ ...args, id: 'missing', at: '2027-01-01' }), /timezone/);
  await current().schedule({ ...args, id: 'cancel' });
  assert.equal(current().cancel('cancel').cancelled, true);
  db.close();
  db = openWakeStore(dir);
  idle = true;
  await current().tick();
  now = 2100;
  await current('b').tick();
  await current('a', 'elsewhere').tick();
  idle = false;
  await current().tick();
  assert.equal(messages.length, 0);
  idle = true;
  await Promise.all([current().tick(), current().tick()]);
  db.close();
  db = openWakeStore(dir);
  await current().tick();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].customType, 'work-item-wake');
  assert.match(messages[0].content, /not a new operator/i);
  now = 1000;
  await current().schedule({ ...args, id: 'done' });
  await call(server, 'complete_task', { task });
  now = 3000;
  await current().tick();
  assert.equal(messages.length, 1);
});
test('failed delivery stays uncertain and does not automatically retry; revoked access cannot wake', async (t) => {
  const { dir, server, service, call } = fixture(t);
  let now = 1,
    count = 0;
  const db = openWakeStore(dir);
  t.after(() => db.close());
  const w = workSession({
    db,
    server,
    call,
    session: 'a',
    cwd: dir,
    now: () => now,
    live: () => true,
    notify: () => {
      count++;
      throw Error('unknown');
    },
  });
  const task = (await call(server, 'create_task', { title: 'check' })).task.ref;
  await w.schedule({ id: 'job', at: new Date(100).toISOString(), task, next: 'check' });
  now = 101;
  service.setAcl({ kind: 'operator' }, 'default', [{ principal: 'operator', permissions: ['read'] }]);
  await assert.rejects(w.tick(), /forbidden/);
  assert.equal(count, 0);
  service.setAcl({ kind: 'operator' }, 'default', []);
  now += 60000;
  await assert.rejects(w.tick(), /unknown/);
  await w.tick();
  assert.equal(count, 1);
  assert.equal(w.list().wakes[0].state, 'dispatching');
});
test('central sync survives SQLite restart and rejects reordered snapshots, missing assign permission and foreign scope', async (t) => {
  const { dir } = fixture(t);
  const open = async () => {
    const storage = await sqliteStorage({ directory: dir });
    const service = createWorkItemsService({ storage, instanceId: 'sync-instance' });
    service.syncAgents([{ id: 'a' }, { id: 'b' }]);
    return { storage, service };
  };
  let { storage, service } = await open();
  const sync = (id, revision) =>
    service.tool({ kind: 'agent', id }, 'invoke_provider_action', {
      action: 'webui.sync_progress',
      arguments: { key: 'a'.repeat(64), title: 'test', revision, description: String(revision) },
    });
  const ref = (await sync('a', 2)).task.ref;
  storage.close();
  ({ storage, service } = await open());
  t.after(() => storage.close());
  assert.equal((await sync('a', 1)).task.description, '2');
  assert.equal((await sync('a', 3)).task.ref, ref);
  assert.notEqual((await sync('b', 2)).task.ref, ref);
  service.setAcl({ kind: 'operator' }, 'default', [{ principal: 'agent:a', permissions: ['read'] }]);
  assert.equal((await sync('a', 4)).error.code, 'forbidden');
});
