import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';

test('in-flight initial state read rejects a snapshot invalidated by an event', async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-initial-race-'));
 class Fake extends EventEmitter {
  id = 'initial-race'; cwd = dir; dialogs = new Map();
  async ready() { return { sessionId: this.id }; }
  async snapshot() { return { entries: [], leafId: null, busy: false }; }
  async command(type) {
   if (type !== 'get_state') throw Error('unexpected RPC');
   this.emit('event', { type: 'session_info_changed' });
   return { isStreaming: false };
  }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory: dir, roots: [dir], sessionRoots: [dir], makeRpc: () => new Fake() });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 try {
  const created = await fetch(origin + '/api/pi/sessions', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ cwd: dir }) });
  assert.equal(created.status, 201);
  const result = await fetch(origin + '/api/pi/sessions/initial-race/snapshot?view=remote');
  assert.equal(result.status, 409);
 } finally { await service.stop(); await rm(dir, { recursive: true, force: true }); }
});

for (const changed of [false, true]) test(`unpersisted worker snapshot ${changed ? 'invalidates on capture event' : 'uses initial capture'}`, async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-initial-'));
 const phases=[];
 class Fake extends EventEmitter {
  id = 'initial-worker'; cwd = dir; dialogs = new Map();
  async ready() { return {sessionId: this.id}; }
  async snapshot() {
   if (changed) this.emit('event', { type: 'session_info_changed' });
   return {entries: [], leafId: null, busy: false};
  }
  async command(type) { if (type === 'prompt') {
    this.emit('event',{type:'agent_start'});
    this.emit('event',{type:'tool_execution_start',toolCallId:'private-id',toolName:'read',args:{path:'private-path'}});
    this.emit('event',{type:'tool_execution_end',toolCallId:'private-id',toolName:'read',result:{}});
    this.emit('event',{type:'agent_settled'});
    return {};
   } if (type === 'get_state') return { isStreaming: false }; throw Error('unexpected RPC'); }
  async close() { this.emit('exit'); }
 }
 const service = await createPiService({ directory: dir, roots: [dir], sessionRoots: [dir], makeRpc: () => new Fake(), observePhase:mark=>{phases.push(mark);throw Error('sink offline')} });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 try {
  const created = await fetch(origin + '/api/pi/sessions', {method:'POST', headers:{origin, 'content-type':'application/json', 'x-hayate-webui':'1'}, body:JSON.stringify({cwd:dir})});
  assert.equal(created.status, 201);
  const result = await fetch(origin + '/api/pi/sessions/initial-worker/snapshot?view=remote');
  assert.equal(result.status, changed ? 502 : 200, 'unavailable history is not a native state conflict');
  if (!changed) {
   const prompt = await fetch(origin + '/api/pi/sessions/initial-worker/prompt', {method:'POST', headers:{origin, 'content-type':'application/json', 'x-hayate-webui':'1'}, body:JSON.stringify({text:'isolated test'})});
   assert.equal(prompt.status, 200);
   assert.deepEqual(phases.map(p=>p.phase),['ingress','turn','tool-start','tool-end','settled']);
   assert.ok(!JSON.stringify(phases).includes('private'));
   const after = await fetch(origin + '/api/pi/sessions/initial-worker/snapshot?view=remote');
   assert.equal(after.status, 200);
   const retained = await after.json();
   assert.equal(retained.stale, true, 'retained page must be identified as stale');
   assert.equal(retained.readOnly, true, 'retained page cannot accept input');
  }
 } finally { await service.stop(); await rm(dir, {recursive:true, force:true}); }
});
