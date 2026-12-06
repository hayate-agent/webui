import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createModelPreviews, previewVersion } from '../pi-adapter/model-preview.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// No real PI processes, model traffic or operator sessions in these checks.
test('preview successes are shared per folder/version and changes invalidate the cache', async () => {
 let stamp = '1', launches = 0;
 const children = new Set();
 class Worker extends EventEmitter { async close() { this.emit('exit'); } }
 const preview = createModelPreviews({ children, version: async () => stamp, makeRpc: () => { launches++; return new Worker(); }, load: async () => ({ current: { model: stamp } }) });
 const first = await preview('/a', 'pi'); await first.done;
 assert.equal(first.status, 'ready');
 assert.equal(await preview('/a', 'pi'), first); assert.equal(launches, 1);
 stamp = '2'; const second = await preview('/a', 'pi'); await second.done;
 assert.equal(second.result.current.model, '2'); assert.equal(launches, 2);
 const other = await preview('/b', 'pi'); await other.done;
 assert.equal(launches, 3); assert.equal(children.size, 0);
});

test('preview shares in-flight work and reserves capacity until actual process exit', async () => {
 let release, worker, launches = 0;
 const gate = new Promise(resolve => { release = resolve; });
 class Worker extends EventEmitter { async close() { throw Error('native exit unknown'); } }
 const preview = createModelPreviews({ children: new Set(), version: async () => '', makeRpc: () => { launches++; return worker = new Worker(); }, load: async () => { await gate; throw Error('private-error'); } });
 const a = await preview('/a', 'pi');
 assert.equal(await preview('/a', 'pi'), a);
 assert.equal((await preview('/b', 'pi')).code, 'preview-busy');
 release(); await a.done;
 assert.equal(a.status, 'failed');
 assert.equal((await preview('/a', 'pi')).code, 'preview-failed');
 assert.equal(launches, 1, 'lost shutdown receipt does not admit a second runtime');
 preview.forgetFailure(a);
 assert.equal((await preview('/a', 'pi')).code, 'preview-busy');
 worker.emit('exit');
 const b = await preview('/b', 'pi'); await b.done;
 assert.equal(launches, 2); worker.emit('exit');
});


test('configuration changes during startup do not hide the admitted preview job', async () => {
 let stamp = 'before', release, launches = 0;
 const gate = new Promise(resolve => { release = resolve; });
 class Worker extends EventEmitter { async close() { this.emit('exit'); } }
 const preview = createModelPreviews({ children: new Set(), version: async () => stamp, makeRpc: () => { launches++; return new Worker(); }, load: async () => { await gate; return { current: { model: stamp } }; } });
 const first = await preview('/a', 'pi'); stamp = 'after';
 assert.equal(await preview('/a', 'pi'), first, 'polls must retain the in-flight job even if startup writes configuration metadata');
 release(); await first.done;
 const refreshed = await preview('/a', 'pi'); await refreshed.done;
 assert.equal(launches, 2, 'a real configuration change invalidates the completed result');
 assert.equal(refreshed.result.current.model, 'after');
});

test('native config fingerprint changes when local settings or agent catalogs change', async () => {
 const root = await mkdtemp(path.join(os.tmpdir(), 'pi-preview-version-'));
 const previous = process.env.PI_CODING_AGENT_DIR;
 process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
 const cwd = path.join(root, 'work');
 await mkdir(path.join(cwd, '.pi'), { recursive: true }); await mkdir(process.env.PI_CODING_AGENT_DIR);
 try {
  const first = await previewVersion(cwd);
  await writeFile(path.join(cwd, '.pi', 'settings.json'), '{"defaultModel":"changed"}');
  const second = await previewVersion(cwd); assert.notEqual(first, second);
  await writeFile(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), '{"providers":{}}');
  const catalog = await previewVersion(cwd); assert.notEqual(catalog, second);
  const generated = path.join(process.env.PI_CODING_AGENT_DIR, 'homelab-ai-gateway-models.json');
  await writeFile(generated, JSON.stringify({ baseUrl: 'https://models.example', fetchedAt: 'first', models: [{ id: 'a' }] }));
  const generatedVersion = await previewVersion(cwd);
  await writeFile(generated, JSON.stringify({ baseUrl: 'https://models.example', fetchedAt: 'second', models: [{ id: 'a' }] }));
  assert.equal(await previewVersion(cwd), generatedVersion, 'refresh timestamps must not invalidate their own preview');
  await writeFile(generated, JSON.stringify({ baseUrl: 'https://models.example', fetchedAt: 'third', models: [{ id: 'b' }] }));
  assert.notEqual(await previewVersion(cwd), generatedVersion, 'changed model content still invalidates defaults');
 } finally {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
  await rm(root, { recursive: true, force: true });
 }
});
