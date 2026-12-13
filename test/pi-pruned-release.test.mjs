import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
// The adapter is loaded from a release copy below; these literal imports keep CI test selection exact.
import '../pi-adapter/service.mjs';
import '../pi-adapter/persistent-rpc.mjs';
import '../pi-adapter/release-lease.mjs';

// Production regression (Minato, 2026-12-12): the native updater pruned the
// release a running gateway was loaded from. The next broker fork died with
// MODULE_NOT_FOUND before native PI existed, yet its admission stayed
// "starting" forever and the UI reported `owner-unavailable` for every retry.
// This drives the real gateway, broker fork and a PI fixture process; nothing is mocked.
const repository = fileURLToPath(new URL('..', import.meta.url));

async function release() {
 const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-prune-')));
 const code = path.join(root, 'software-updates/releases', randomUUID(), 'webui');
 await mkdir(code, { recursive: true });
 await cp(path.join(repository, 'pi-adapter'), path.join(code, 'pi-adapter'), { recursive: true });
 await writeFile(path.join(code, 'package.json'), JSON.stringify({ type: 'module' }));
 await symlink(path.join(repository, 'node_modules'), path.join(code, 'node_modules'));
 const runtime = path.join(root, 'runtime'); await mkdir(runtime, { mode: 0o700 });
 const launches = path.join(root, 'launches'), prompts = path.join(root, 'prompts');
 const executable = path.join(root, 'pi-fixture');
 await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
 const frame = JSON.parse(line); let data = {};
 if (frame.type === 'get_state') data = { sessionId: 'pruned-test', sessionFile: ${JSON.stringify(path.join(root, 'history.jsonl'))}, isStreaming: false, model: null, thinkingLevel: 'off' };
 if (frame.type === 'get_entries') data = { entries: [], leafId: null };
 if (frame.type === 'prompt') fs.appendFileSync(${JSON.stringify(prompts)}, frame.message + '\\n');
 console.log(JSON.stringify({ type: 'response', id: frame.id, success: true, data }));
}).on('close', () => process.exit());
`, { mode: 0o700 });
 const { createPiService } = await import(pathToFileURL(path.join(code, 'pi-adapter/service.mjs')).href);
 const service = await createPiService({ directory: runtime, roots: [root], sessionRoots: [root], executable });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = async body => {
  const response = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  return response.json();
 };
 const settle = async input => {
  for (const end = Date.now() + 15000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
   const result = await post(input); if (result.status !== 'starting') return result;
  }
  throw Error('startup did not settle');
 };
 const lines = async file => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
 return { root, code, runtime, service, post, settle, launches: () => lines(launches), prompts: () => lines(prompts),
  manifests: async () => (await readdir(path.join(runtime, 'rpc')).catch(() => [])).filter(name => name.endsWith('.json')),
  async close() { await service.stop().catch(() => {}); await rm(root, { recursive: true, force: true }); } };
}

test('a pruned broker entry is a definite, retryable startup failure: same key, one chat, no prompt', { timeout: 30000 }, async () => {
 const f = await release();
 let probe;
 try {
  const broker = path.join(f.code, 'pi-adapter/rpc-broker.mjs');
  await rename(broker, broker + '.pruned'); // what prune() does to the running gateway's release
  const input = { async: true, idempotencyKey: randomUUID(), cwd: f.root };
  const failed = await f.settle(input);
  assert.equal(failed.status, 'failed', 'never an endless owner-unavailable reconciliation');
  assert.equal(failed.code, 'startup-failed');
  assert.deepEqual(await f.manifests(), [], 'a never-spawned admission is retired, not left starting');
  assert.deepEqual(await f.launches(), [], 'no native PI was started');
  // The draft stays client-side; an explicit retry reuses the very same creation identity.
  await rename(broker + '.pruned', broker);
  const ready = await f.settle(input);
  assert.equal(ready.status, 'ready'); assert.equal(ready.id, 'pruned-test');
  const again = await f.post(input);
  assert.equal(again.status, 'ready'); assert.equal(again.id, ready.id, 'retry checks the same conversation');
  assert.equal((await f.launches()).length, 1, 'exactly one native PI, no duplicate chat');
  assert.deepEqual(await f.prompts(), [], 'startup never sends the draft');
  const [manifest] = await f.manifests();
  assert.equal(JSON.parse(await readFile(path.join(f.runtime, 'rpc', manifest), 'utf8')).id, 'pruned-test');
  const { recoverRpc } = await import(pathToFileURL(path.join(f.code, 'pi-adapter/persistent-rpc.mjs')).href);
  [probe] = await recoverRpc(f.runtime);
  assert.equal(probe?.id, 'pruned-test', 'a spawned owner is never retired by recovery');
 } finally { await probe?.close({ abort: true }).catch(() => {}); await f.close(); }
});

test('gateway recovery retires a fenced admission that never spawned, but keeps legacy and spawned ones', async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-retire-')));
 try {
  const { recoverRpc, retireUnspawned } = await import('../pi-adapter/persistent-rpc.mjs');
  const { SPAWN_FENCE } = await import('../pi-adapter/rpc-broker.mjs');
  const { currentBootId } = await import('../pi-adapter/owner-socket-recovery.mjs');
  const bootId = await currentBootId();
  const registry = path.join(directory, 'rpc'); await mkdir(registry, { recursive: true, mode: 0o700 });
  const write = (key, extra) => writeFile(path.join(registry, key + '.json'), JSON.stringify({ version: 1, bootId, key, id: `starting_${key}`, cwd: directory, starting: true, ...extra }), { mode: 0o600 });
  await write('a'.repeat(16), { fence: SPAWN_FENCE });
  await write('b'.repeat(16), { fence: SPAWN_FENCE, spawned: true });
  await write('c'.repeat(16), {}); // a pre-fence broker may own PI: never inferred
  const recovered = await recoverRpc(directory);
  assert.deepEqual(recovered.map(worker => worker.key).sort(), ['b'.repeat(16), 'c'.repeat(16)]);
  for (const worker of recovered) worker.detach();
  assert.ok(!existsSync(path.join(registry, 'a'.repeat(16) + '.json')));
  assert.equal(await retireUnspawned(directory, 'b'.repeat(16)), false);
  assert.equal(await retireUnspawned(directory, 'c'.repeat(16)), false);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('release lease names the managed release of a symlinked launch and is removed on stop', async () => {
 const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-lease-')));
 try {
  const id = randomUUID(), base = path.join(root, 'software-updates');
  const script = path.join(base, 'releases', id, 'webui/scripts/webui-service.mjs');
  await mkdir(path.dirname(script), { recursive: true }); await writeFile(script, '');
  await symlink(path.join('releases', id), path.join(base, 'current'));
  const { holdReleaseLease, managedRelease } = await import('../pi-adapter/release-lease.mjs');
  assert.deepEqual(await managedRelease(path.join(base, 'current/webui/scripts/webui-service.mjs')), { root: base, release: id });
  assert.equal(await managedRelease(path.join(repository, 'scripts/webui-service.mjs')), undefined, 'a checkout holds no lease');
  const remove = await holdReleaseLease({ file: path.join(base, 'current/webui/scripts/webui-service.mjs'), pid: 4242 });
  const lease = JSON.parse(await readFile(path.join(base, 'leases/webui-4242.json'), 'utf8'));
  assert.equal(lease.release, id); assert.equal(lease.pid, 4242); assert.equal(lease.component, 'webui');
  await remove(); assert.ok(!existsSync(path.join(base, 'leases/webui-4242.json')));
  const { invokedDirectly } = await import('../scripts/webui-service.mjs');
  const real = path.join(repository, 'scripts/webui-service.mjs'), link = path.join(root, 'link.mjs'); await symlink(real, link);
  assert.equal(invokedDirectly(link, pathToFileURL(real).href), true, 'symlinked service entry still runs');
  assert.equal(invokedDirectly(path.join(repository, 'scripts/start-local.mjs'), pathToFileURL(real).href), false);
 } finally { await rm(root, { recursive: true, force: true }); }
});
