import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { installConnector } from '../scripts/install-connector.mjs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import connector, { connectorDirectory, GUIDE_GRACE_MS } from '../pi-adapter/extension.mjs';
import { createOwnerServer } from '../pi-adapter/owner-server.mjs';
import { createPiService } from '../pi-adapter/service.mjs';
import net from 'node:net';

test('connector reads .pi service configuration without an environment requirement', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-config-'));
 const file = path.join(directory, 'webui.json');
 try {
  assert.equal(connectorDirectory({}, file), undefined);
  await writeFile(file, JSON.stringify({ version: 1, bridgeDir: directory }));
  assert.equal(connectorDirectory({}, file), directory);
  assert.equal(connectorDirectory({ PI_WEBUI_BRIDGE_DIR: '/test-override' }, file), '/test-override');
  await writeFile(file, '{invalid'); assert.equal(connectorDirectory({}, file), undefined);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('connector controls existing owner and relays live output without creating runtime', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-connector-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR;
 process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), prompts = [];
 let busy = false, aborted = false;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, abort: async () => { aborted = true; }, sessionManager: {
  getSessionId: () => 'existing-session', getSessionName: () => 'Existing', getBranch: () => [{ id: 'entry', type: 'message', message: { role: 'user', content: 'hello' } }], getLeafId: () => 'entry',
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: (...args) => prompts.push(args), setSessionName: () => {} });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  assert.equal(server.list()[0].id, 'existing-session');
  const state = await server.command('existing-session', 'snapshot');
  assert.equal(state.leafId, 'entry');
  await server.command('existing-session', 'prompt', { text: 'From browser' });
  assert.equal(prompts[0][0], 'From browser');
  busy = true;
  await assert.rejects(server.command('existing-session', 'prompt', { text: 'Ambiguous mode' }), /rejected/);
  await server.command('existing-session', 'prompt', { text: 'Steer', mode: 'steer' });
  assert.equal(prompts[1][1].deliverAs, 'steer');
  await server.command('existing-session', 'prompt', { text: 'Follow up', mode: 'followUp' });
  assert.equal(prompts.at(-1)[1].deliverAs, 'followUp');
  await server.command('existing-session', 'prompt', { text: '/new' });
  assert.equal(prompts.at(-1)[0], '/new', 'native runtime, not bridge busy heuristics, decides slash execution');
  await server.command('existing-session', 'abort'); assert.equal(aborted, true);
  await assert.rejects(server.command('existing-session', 'reload'), /rejected/);
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  for (const text of ['/commit-and-push', '/new', '/skill:arbitrary args', '/unknown-command']) {
   await server.command('existing-session', 'prompt', { text });
   assert.equal(prompts.at(-1)[0], text);
   assert.equal(prompts.at(-1)[1].expandPromptTemplates, true);
   handlers.get('agent_settled')({ type: 'agent_settled' });
  }
  await server.command('existing-session', 'prompt', { text: 'Explicit idle steer', mode: 'steer' });
  assert.equal(prompts.at(-1)[1].deliverAs, 'steer');
  handlers.get('agent_settled')({ type: 'agent_settled' });
  await server.command('existing-session', 'prompt', { text: 'Explicit idle follow up', mode: 'followUp' });
  assert.equal(prompts.at(-1)[1].deliverAs, 'followUp');
  handlers.get('agent_settled')({ type: 'agent_settled' });
  const image = { type: 'image', mimeType: 'image/png', data: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64') };
  await server.command('existing-session', 'prompt', { text: 'Describe the image', images: [image] });
  assert.deepEqual(prompts.at(-1)[0], [{ type: 'text', text: 'Describe the image' }, image], 'native PI receives actual image content');
  handlers.get('agent_settled')({ type: 'agent_settled' });
  await assert.rejects(server.command('existing-session', 'prompt', { text: 'Invalid image', images: [{ ...image, mimeType: 'image/jpeg' }] }), /rejected/);
  const reloaded = await server.command('existing-session', 'reload');
  assert.equal(reloaded.operation, 'reload');
  assert.equal(reloaded.completion, 'reconnect-required');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(prompts.at(-1)[0], /^\/webui-reload-runtime [a-z0-9]+$/);
  assert.equal(prompts.at(-1)[1].expandPromptTemplates, true);
  const output = once(server.events, 'event');
  handlers.get('message_update')({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'live' } });
  assert.equal((await output)[0].event.assistantMessageEvent.delta, 'live');
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('native handled terminal commands need no settled event; model prompts still reserve admission', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-handled-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), commands = new Map(), prompts = [];
 let busy = false, finishAsync;
 const events = {on:(name,fn)=>handlers.set(name,fn)};
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'handled-session', getSessionName: () => 'Handled', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ events, registerCommand: (name, options) => commands.set(name, options), on: (name, callback) => handlers.set(name, callback),
  getCommands: () => [{ name: 'status', source: 'extension' }, { name: 'start-work', source: 'extension' }, { name: 'async-command', source: 'extension' }, { name: 'template', source: 'prompt' }],
  sendUserMessage: (text, options) => {
   prompts.push([text, options]);
   if (text === '/start-work') busy = true;
   if (text === '/async-command') void new Promise(resolve => { finishAsync = resolve; });
  }, setSessionName: () => {} });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  const commandEvent = once(server.events,'event');
  handlers.get('webui:command')({sessionId:'other-session',status:{phase:'wrong session'}});
  handlers.get('webui:command')({sessionId:'handled-session',status:{phase:'Review'}});
  assert.equal((await commandEvent)[0].event.status.phase,'Review');
  // Native extension handlers may return without ever emitting agent_settled.
  for (const text of ['/status', '/status args', '/status']) {
   assert.deepEqual(await server.command('handled-session', 'prompt', { text }), { accepted: true });
  }
  // Match native PI: awaiting extension handlers are not model turns and do
  // not serialize other command submissions. Their own concurrency policy applies.
  await server.command('handled-session', 'prompt', { text: '/async-command' });
  await server.command('handled-session', 'prompt', { text: '/status' });
  finishAsync();
  await server.command('handled-session', 'prompt', { text: '/start-work' });
  await assert.rejects(server.command('handled-session', 'prompt', { text: 'busy native turn' }), /rejected/);
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  for (const text of ['plain message', '/template', '/skill:arbitrary', '/unknown-command']) {
   await server.command('handled-session', 'prompt', { text });
   await assert.rejects(server.command('handled-session', 'prompt', { text: 'ambiguous second send' }), /rejected/);
   handlers.get('agent_settled')({ type: 'agent_settled' });
  }
  await server.command('handled-session', 'prompt', { text: '/status' });
  assert.equal((await server.command('handled-session', 'reload')).operation, 'reload', 'handled command does not block reload');
  await new Promise(resolve => setTimeout(resolve, 40));
  const match = /^\/webui-reload-runtime ([a-z0-9]+)$/.exec(prompts.at(-1)[0]);
  assert.ok(match, 'reload command includes its nonce');
  const failed = once(server.events, 'event');
  await commands.get('webui-reload-runtime').handler(match[1], { reload: async () => {} });
  assert.equal((await failed)[0].event.type, 'webui_reload_failed');
  await server.command('handled-session', 'prompt', { text: 'after reload refusal' });
  assert.equal(prompts.at(-1)[0], 'after reload refusal');
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('HTTP idle reaches the native queue; old connectors are rejected without dispatch', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-http-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR;
 process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory] });
 const handlers = new Map(), prompts = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'native-idle', getSessionName: () => 'Idle', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: (...args) => prompts.push(args) });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = (id, mode) => fetch(`${origin}/api/pi/sessions/${id}/prompt`, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify({ text: 'queued', mode }) });
 let legacy;
 try {
  const registered = once(service.owners.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  assert.ok(service.owners.list().find(owner => owner.id === 'native-idle').features.includes('idle-prompt-v1'));
  legacy = net.createConnection(service.owners.socketPath);
  await once(legacy, 'connect'); const legacyRegistered = once(legacy, 'data');
  legacy.write(JSON.stringify({ type: 'register', sessionId: 'legacy', cwd: directory, features: [] }) + '\n'); await legacyRegistered;
  let legacyCommand = false; legacy.on('data', () => { legacyCommand = true; });
  assert.equal((await post('legacy', 'idle')).status, 409);
  assert.equal(legacyCommand, false);
  const originalCommand = service.owners.command;
  let dispatched;
  const dispatch = new Promise(resolve => { dispatched = resolve; });
  service.owners.command = (...args) => { if (args[0] === 'native-idle' && args[1] === 'prompt') dispatched(args[2]); return originalCommand(...args); };
  const response = post('native-idle', 'idle');
  assert.deepEqual(await dispatch, { text: 'queued', mode: 'idle' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(prompts, [], 'busy connector must not execute a default prompt');
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.equal((await response).status, 200);
  assert.deepEqual(prompts, [['queued', { expandPromptTemplates: true }]], 'idle dispatch has no steer or followUp mapping');
 } finally {
  legacy?.destroy(); handlers.get('session_shutdown')(); await service.stop();
  await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('native idle queue is FIFO, never remaps delivery, and is discarded on disconnect', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR;
 process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), prompts = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'idle-session', getSessionName: () => 'Idle', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: (...args) => prompts.push(args) });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  const first = server.command('idle-session', 'prompt', { text: 'one', mode: 'idle' });
  const second = server.command('idle-session', 'prompt', { text: 'two', mode: 'idle' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(prompts.length, 0);
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  await first;
  assert.deepEqual(prompts[0], ['one', { expandPromptTemplates: true }]);
  assert.equal(prompts.length, 1, 'reservation prevents a second start before settlement');
  handlers.get('agent_settled')({ type: 'agent_settled' });
  await second;
  assert.deepEqual(prompts[1], ['two', { expandPromptTemplates: true }]);
  let settled = false;
  const queued = server.command('idle-session', 'prompt', { text: 'timed out', mode: 'idle' }, 20).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(settled, false);
  handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.deepEqual(await queued, { accepted: true });
  assert.equal(prompts.filter(([text]) => text === 'timed out').length, 1);
  busy = true;
  const abandoned = server.command('idle-session', 'prompt', { text: 'abandoned', mode: 'idle' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const rejected = assert.rejects(abandoned, /disconnected/);
  const disconnected = once(server.events, 'change');
  await server.close(); await disconnected; await rejected;
  await new Promise(resolve => setTimeout(resolve, 20));
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.equal(prompts.filter(([text]) => text === 'abandoned').length, 0);
  assert.equal(prompts.filter(([text]) => text === 'timed out').length, 1);
 } finally {
  handlers.get('session_shutdown')(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('idle prompt retains its response after the default timeout during a long busy phase', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-long-busy-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), calls = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'long-busy', getSessionName: () => 'Long busy', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: text => calls.push(text) });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  let settled = false;
  const pending = server.command('long-busy', 'prompt', { text: 'late', mode: 'idle' }).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 30_100));
  assert.equal(settled, false);
  assert.deepEqual(calls, []);
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.deepEqual(await pending, { accepted: true });
  assert.deepEqual(calls, ['late']);
  await server.command('long-busy', 'snapshot');
  assert.deepEqual(calls, ['late']);
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('native idle queue is discarded on session shutdown', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-shutdown-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), calls = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'shutdown', getSessionName: () => 'Shutdown', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: text => calls.push(text) });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  const rejected = assert.rejects(server.command('shutdown', 'prompt', { text: 'abandoned', mode: 'idle' }), /disconnected/);
  await new Promise(resolve => setTimeout(resolve, 20));
  handlers.get('session_shutdown')(); await rejected;
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.deepEqual(calls, []);
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('native idle queue stops after an uncertain send error', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-error-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), calls = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'error-session', getSessionName: () => 'Error', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: text => { calls.push(text); throw Error('uncertain'); } });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  const first = assert.rejects(server.command('error-session', 'prompt', { text: 'one', mode: 'idle' }), /outcome unknown/);
  const second = assert.rejects(server.command('error-session', 'prompt', { text: 'two', mode: 'idle' }), /rejected/);
  await new Promise(resolve => setTimeout(resolve, 20));
  busy = false; handlers.get('agent_settled')({ type: 'agent_settled' });
  await Promise.all([first, second]);
  handlers.get('agent_settled')({ type: 'agent_settled' });
  assert.deepEqual(calls, ['one']);
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('reload reservation is released only by the native command proving the runtime was not replaced', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-reload-wedge-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map(), commands = new Map(), calls = [], events = [];
 let reload = async () => { throw Error('Wait for compaction to finish before reloading.'); };
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => true, sessionManager: {
  getSessionId: () => 'reload-wedge', getSessionName: () => 'Reload', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: (name, options) => commands.set(name, options), on: (name, callback) => handlers.set(name, callback), sendUserMessage: (...args) => calls.push(args) });
 server.events.on('event', ({ event }) => events.push(event));
 const native = async () => { const [text] = calls.at(-1); const space = text.indexOf(' '); await commands.get(text.slice(1, space)).handler(text.slice(space + 1), { reload: () => reload() }); };
 const settle = () => new Promise(resolve => setTimeout(resolve, 40));
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  // 1. SDK swallows the reload error (no agent_settled ever follows a slash command).
  await server.command('reload-wedge', 'reload'); await settle();
  await assert.rejects(server.command('reload-wedge', 'prompt', { text: 'while reloading' }), /rejected/, 'reservation holds until the command reports');
  await assert.rejects(native(), /compaction/, 'native error still reaches the SDK error path');
  await settle();
  assert.ok(events.some(event => event.type === 'webui_reload_failed'));
  await server.command('reload-wedge', 'prompt', { text: 'after failed reload' });
  assert.equal(calls.at(-1)[0], 'after failed reload', 'session is no longer wedged');
  // 2. A native early return (refused without throwing) also proves no replacement happened.
  handlers.get('agent_settled')({ type: 'agent_settled' });
  reload = async () => {};
  await server.command('reload-wedge', 'reload'); await settle(); await native(); await settle();
  assert.equal(events.filter(event => event.type === 'webui_reload_failed').at(-1).reason, 'not-reloaded');
  await server.command('reload-wedge', 'prompt', { text: 'after refused reload' });
  // 3. A foreign or replayed invocation without the admitted nonce never releases a live reservation.
  const before = events.length;
  await commands.get('webui-reload-runtime').handler('', { reload: () => reload() });
  await commands.get('webui-reload-runtime').handler('stale', { reload: () => reload() });
  await settle();
  assert.equal(events.length, before);
  await assert.rejects(server.command('reload-wedge', 'prompt', { text: 'still running' }), /rejected/, 'unsettled prompt stays reserved: no signal, no release');
  // 4. Successful reload: session_shutdown precedes completion; the old instance releases nothing.
  handlers.get('agent_settled')({ type: 'agent_settled' });
  reload = async () => { handlers.get('session_shutdown')({ type: 'session_shutdown', reason: 'reload' }); };
  await server.command('reload-wedge', 'reload'); await settle();
  const failures = events.filter(event => event.type === 'webui_reload_failed').length;
  await native(); await settle();
  assert.equal(events.filter(event => event.type === 'webui_reload_failed').length, failures);
  assert.equal(calls.filter(([text]) => text.startsWith('/webui-reload-runtime')).length, 3, 'reload is never replayed');
  // 5. Accepted reload that fails after session_shutdown (e.g. resource load): the old runtime is
  // already gone, so the stale handler must neither report failure nor touch the new reservation.
  const reregistered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await reregistered;
  reload = async () => { handlers.get('session_shutdown')({ type: 'session_shutdown', reason: 'reload' }); throw Error('resource load failed'); };
  await server.command('reload-wedge', 'reload'); await settle();
  const failuresAfterShutdown = events.filter(event => event.type === 'webui_reload_failed').length;
  await assert.rejects(native(), /resource load failed/);
  await settle();
  assert.equal(events.filter(event => event.type === 'webui_reload_failed').length, failuresAfterShutdown, 'no false failure once replacement started');
  assert.equal(calls.filter(([text]) => text.startsWith('/webui-reload-runtime')).length, 4, 'reload is never replayed');
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('legacy connector prompt failures remain unknown, not proven rejection', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-legacy-outcome-'));
 const server = await createOwnerServer(directory);
 const peer = net.createConnection(server.socketPath);
 try {
  await once(peer, 'connect');
  const registered = once(peer, 'data');
  peer.write(JSON.stringify({ type: 'register', sessionId: 'legacy-outcome', cwd: directory, features: [] }) + '\n');
  await registered;
  peer.on('data', chunk => {
   const command = JSON.parse(String(chunk));
   peer.write(JSON.stringify({ type: 'response', id: command.id, success: false, reason: 'busy' }) + '\n');
  });
  await assert.rejects(server.command('legacy-outcome', 'prompt', { text: 'hello' }), /outcome unknown/);
 } finally { peer.destroy(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('HTTP distinguishes pre-dispatch rejection from uncertain native throws, including idle', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-outcome-http-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR; process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory] });
 const handlers = new Map(), calls = [];
 let busy = true;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'outcome', getSessionName: () => 'Outcome', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: text => { calls.push(text); throw Error('Busy: misleading native error'); } });
 const origin = `http://127.0.0.1:${service.server.address().port}`;
 const post = async body => { const response = await fetch(`${origin}/api/pi/sessions/outcome/prompt`, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
 try {
  const registered = once(service.owners.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  const refused = await post({ text: 'busy' });
  assert.equal(refused.status, 409); assert.equal(refused.body.code, 'not-delivered'); assert.equal(refused.body.reason, 'busy');
  assert.deepEqual(calls, []); busy = false;
  for (const mode of ['steer', 'idle']) {
   const result = await post({ text: mode, mode });
   assert.equal(result.status, 502); assert.notEqual(result.body.code, 'not-delivered');
   handlers.get('agent_settled')({ type: 'agent_settled' });
  }
  assert.deepEqual(calls, ['steer', 'idle']);
 } finally {
  handlers.get('session_shutdown')(); await service.stop(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('installed connector gives connected sessions the OpenUI guide on demand, with an exact inline fallback', async () => {
 const { OPENUI_GUIDE } = await import('../pi-adapter/openui-guide.mjs');
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-guide-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR;
 process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map();
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => true, abort: async () => {}, sessionManager: {
  getSessionId: () => 'guide-session', getSessionName: () => 'Guide', getBranch: () => [], getLeafId: () => null } };
 try {
  const bundle = await installConnector({ home: directory });
  const { default: installedConnector } = await import(pathToFileURL(bundle));
  installedConnector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: () => {}, setSessionName: () => {} });
  const hook = handlers.get('before_agent_start');
  assert.equal(hook({ systemPrompt: 'BASE' }), undefined, 'not connected yet: plain code would be shown, so say nothing');
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  // Registration is complete only after the connector receives its ACK.
  for (let i = 0; i < 100 && !hook({ systemPrompt: 'BASE' }); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const { systemPrompt } = hook({ systemPrompt: 'BASE' });
  assert.ok(systemPrompt.startsWith('BASE\n\n<webui_openui>\n'));
  assert.match(systemPrompt, /language `openui`/);
  assert.match(systemPrompt, /`hayate-app`/);
  assert.ok(systemPrompt.length < 2048, 'only a short reference in the normal prompt');
  const file = JSON.parse(systemPrompt.match(/read the complete .* guide at ("(?:[^"\\]|\\.)*")\./)[1]);
  assert.equal(path.dirname(file), directory, 'installed connector serves its own local copy');
  assert.deepEqual(await readFile(file), Buffer.from(OPENUI_GUIDE), 'the reference is readable and byte-exact');
  assert.equal(hook({ systemPrompt }), undefined, 'never appended twice');
  assert.equal(hook({}), undefined); assert.equal(hook({ systemPrompt: 7 }), undefined);
  const fallback = `BASE\n\n<webui_openui>\n${OPENUI_GUIDE}\n</webui_openui>`;
  await writeFile(file, 'invalid guide');
  assert.equal(hook({ systemPrompt: 'BASE' }).systemPrompt, fallback, 'altered file causes full fallback');
  assert.equal(await readFile(file, 'utf8'), 'invalid guide', 'does not overwrite an existing entry');
  await rm(file);
  const other = path.join(directory, 'elsewhere.md');
  await writeFile(other, OPENUI_GUIDE, { mode: 0o600 });
  await symlink(other, file);
  assert.equal(hook({ systemPrompt: 'BASE' }).systemPrompt, fallback, 'does not trust a symlink even with the correct bytes');
  assert.equal(hook({ systemPrompt: fallback }), undefined, 'inline fallback is also deduplicated');
  await rm(file);
  assert.equal(hook({ systemPrompt: 'BASE' }).systemPrompt, systemPrompt, 'recovers if the guide is removed');
  // Blocks in the chat reach the dashboard tools, so the agent must be told how; it must never be told they cannot.
  assert.doesNotMatch(OPENUI_GUIDE, /cannot fetch data or call tools/, 'the guide must not deny the tools');
  assert.match(OPENUI_GUIDE, /Query\("<tool>"/); assert.match(OPENUI_GUIDE, /Mutation\("<tool>"/); assert.match(OPENUI_GUIDE, /mcp__<server>__<tool>/);
  assert.match(OPENUI_GUIDE, /Btn\(label: string, action\?: ActionExpression\)/, 'the button is advertised under its real name');
  assert.match(OPENUI_GUIDE, /never offer to build one/);
  assert.match(OPENUI_GUIDE, /## Query — Live Data Fetching/); assert.match(OPENUI_GUIDE, /## Mutation — Write Operations/); assert.match(OPENUI_GUIDE, /## Action — Button Behavior/, 'the generated sections for tools are present');
  // Nothing of OpenUI is withheld from the agents: filters, forms, $variables and every action step are taught and wired.
  assert.match(OPENUI_GUIDE, /## Interactive Filters/); assert.match(OPENUI_GUIDE, /## Forms/);
  for (const step of ['@Run', '@Set', '@Reset', '@OpenUrl', '@StartChat', '@ToAssistant']) assert.ok(OPENUI_GUIDE.includes(step), step);
  assert.match(OPENUI_GUIDE, /@ToAssistant\(message: string, context\?: any\) — Send a message into THIS chat/);
  assert.match(OPENUI_GUIDE, /Input\(name: string, .*value\?: \$binding<string>\)/);
  assert.match(OPENUI_GUIDE, /Button\(label: string, action\?: ActionExpression, variant\?:/);
  assert.doesNotMatch(OPENUI_GUIDE, /there is no `Button`|no `\$variables`/, 'no stale prohibitions');
  const rules = OPENUI_GUIDE.slice(OPENUI_GUIDE.indexOf('## Syntax Rules'), OPENUI_GUIDE.indexOf('## Component Signatures')).match(/^\d+\. /gm).map(item => parseInt(item));
  assert.deepEqual(rules, rules.map((_, index) => index + 1), 'syntax rules are numbered without gaps');
  // Gateway gone: still told during the grace period (a restart must not flip the prompt), not after it.
  await server.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(hook({ systemPrompt: 'BASE' }), 'inside the grace period');
  // Failed reconnect attempts (every 5 s, they close without ever connecting) must not extend the grace period:
  // the real disconnect is ~5.3 s old, the last failed attempt only ~0.3 s. With this offset only the real
  // disconnect is outside the grace period.
  await new Promise(resolve => setTimeout(resolve, 5300));
  const realNow = Date.now; Date.now = () => realNow() + GUIDE_GRACE_MS - 2000;
  try { assert.equal(hook({ systemPrompt: 'BASE' }), undefined, 'failed reconnects do not keep the guide alive'); } finally { Date.now = realNow; }
  Date.now = () => realNow() + GUIDE_GRACE_MS + 1000;
  try { assert.equal(hook({ systemPrompt: 'BASE' }), undefined, 'disconnected for longer than the grace period: say nothing'); } finally { Date.now = realNow; }
 } finally {
  handlers.get('session_shutdown')?.({});
  await server.close();
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
  await rm(directory, { recursive: true, force: true });
 }
});

test('the committed openui guide matches the component library', async () => {
 const { renderGuide } = await import('../scripts/openui-guide.mjs');
 const { readFile } = await import('node:fs/promises');
 assert.equal(await readFile(new URL('../pi-adapter/openui-guide.mjs', import.meta.url), 'utf8'), await renderGuide());
});

test('the agent-facing dashboard reference is generated from the same library and the guide document names every component', async () => {
 const { renderReference } = await import('../scripts/openui-guide.mjs');
 const { readFile } = await import('node:fs/promises');
 assert.equal(await readFile(new URL('../docs/AGENT-DASHBOARD-REFERENCE.md', import.meta.url), 'utf8'), await renderReference(), 'regenerate with: node scripts/openui-guide.mjs --doc');
 const guide = await readFile(new URL('../docs/AGENT-DASHBOARDS.md', import.meta.url), 'utf8');
 for (const name of ['LineChart', 'BarChart', 'PieChart', 'Heatmap', 'Tabs', 'Query', 'Mutation', 'StartChat', 'Hermes', 'hayate-app', 'useTool', 'sandboxed']) assert.ok(guide.includes(name), `docs/AGENT-DASHBOARDS.md mentions ${name}`);
});
