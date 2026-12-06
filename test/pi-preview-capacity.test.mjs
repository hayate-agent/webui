import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPiService } from '../pi-adapter/service.mjs';

test('temporary preview admission is single-flight and released after runtime failure', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-preview-capacity-'));
 let started, release, fail = true, closeFails = false, verifiedStartupExit = false, worker, launches = 0;
 const entered = new Promise(resolve => { started = resolve; });
 const hold = new Promise(resolve => { release = resolve; });
 class Fake extends EventEmitter {
  async command(type) {
   started(); await hold;
   if (verifiedStartupExit) { this.nativeExited = true; throw Error('broker exited before ready; native exit verified'); }
   if (fail) throw Error('fixture preview failure');
   return type === 'get_state' ? { model: { provider: 'p', id: 'm' }, thinkingLevel: 'low' } : { models: [{ provider: 'p', id: 'm', reasoning: true }] };
  }
  async close() { if (closeFails || this.nativeExited) throw Error('lost shutdown acknowledgment'); this.emit('exit'); }
 }
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: () => { launches++; worker = new Fake(); return worker; } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 await mkdir(path.join(directory, '.pi'));
 let revision = 0;
 // The cache fingerprint is path + mtime + ctime + size. A coarse file system clock can give two quick writes the same times, so every
 // write ALSO changes the size: the invalidation never depends on timestamp resolution.
 const invalidate = () => writeFile(path.join(directory, '.pi/settings.json'), JSON.stringify({ revision: ++revision, pad: 'x'.repeat(revision) }));
 const preview = (asyncStatus = false) => fetch(origin + '/api/pi/new-chat-models', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ async: asyncStatus }) });
 try {
  const first = preview(); await entered;
  const concurrent = await preview(true); assert.equal(concurrent.status, 202); assert.equal((await concurrent.json()).status, 'starting');
  assert.equal(launches, 1, 'same configuration shares the temporary runtime');
  release(); assert.notEqual((await first).status, 200);
  fail = false; assert.equal((await preview()).status, 200, 'a failed preview cannot hold its admission slot forever');
  closeFails = true; await invalidate(); assert.notEqual((await preview()).status, 200);
  const count = launches;
  assert.equal((await preview()).status, 503, 'lost close acknowledgment keeps the temporary slot reserved');
  assert.equal(launches, count, 'no replacement process starts without confirmed exit');
  worker.emit('exit'); closeFails = false;
  assert.equal((await preview()).status, 200, 'confirmed native exit releases the reservation');
  verifiedStartupExit = true; await invalidate(); assert.notEqual((await preview()).status, 200);
  verifiedStartupExit = false;
  assert.equal((await preview()).status, 200, 'explicit startup native-exit proof also releases without a transport exit event');
 } finally { release(); closeFails = false; await service.stop(); await rm(directory, { recursive: true, force: true }); }
});
