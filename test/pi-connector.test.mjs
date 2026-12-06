import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import connector, { connectorDirectory, GUIDE_GRACE_MS } from '../pi-adapter/extension.mjs';
import { createOwnerServer } from '../pi-adapter/owner-server.mjs';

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
  const image = { type: 'image', mimeType: 'image/png', data: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64') };
  await server.command('existing-session', 'prompt', { text: 'Describe the image', images: [image] });
  assert.deepEqual(prompts.at(-1)[0], [{ type: 'text', text: 'Describe the image' }, image], 'native PI receives actual image content');
  handlers.get('agent_settled')({ type: 'agent_settled' });
  await assert.rejects(server.command('existing-session', 'prompt', { text: 'Invalid image', images: [{ ...image, mimeType: 'image/jpeg' }] }), /rejected/);
  const reloaded = await server.command('existing-session', 'reload');
  assert.equal(reloaded.operation, 'reload');
  assert.equal(reloaded.completion, 'reconnect-required');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(prompts.at(-1)[0], '/webui-reload-runtime');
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
 const server = await createOwnerServer(directory), handlers = new Map(), prompts = [];
 let busy = false, finishAsync;
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => !busy, sessionManager: {
  getSessionId: () => 'handled-session', getSessionName: () => 'Handled', getBranch: () => [], getLeafId: () => null,
 } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback),
  getCommands: () => [{ name: 'status', source: 'extension' }, { name: 'start-work', source: 'extension' }, { name: 'async-command', source: 'extension' }, { name: 'template', source: 'prompt' }],
  sendUserMessage: (text, options) => {
   prompts.push([text, options]);
   if (text === '/start-work') busy = true;
   if (text === '/async-command') void new Promise(resolve => { finishAsync = resolve; });
  }, setSessionName: () => {} });
 try {
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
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
  assert.equal(prompts.at(-1)[0], '/webui-reload-runtime');
 } finally {
  handlers.get('session_shutdown')(); await server.close(); await rm(directory, { recursive: true, force: true });
  if (prior === undefined) delete process.env.PI_WEBUI_BRIDGE_DIR; else process.env.PI_WEBUI_BRIDGE_DIR = prior;
 }
});

test('connected sessions are told that the WebUI renders openui blocks; unconnected ones are not', async () => {
 const { OPENUI_GUIDE } = await import('../pi-adapter/openui-guide.mjs');
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-guide-'));
 const prior = process.env.PI_WEBUI_BRIDGE_DIR;
 process.env.PI_WEBUI_BRIDGE_DIR = directory;
 const server = await createOwnerServer(directory), handlers = new Map();
 const ctx = { mode: 'tui', cwd: directory, isIdle: () => true, abort: async () => {}, sessionManager: {
  getSessionId: () => 'guide-session', getSessionName: () => 'Guide', getBranch: () => [], getLeafId: () => null } };
 connector({ registerCommand: () => {}, on: (name, callback) => handlers.set(name, callback), sendUserMessage: () => {}, setSessionName: () => {} });
 try {
  const hook = handlers.get('before_agent_start');
  assert.equal(hook({ systemPrompt: 'BASE' }), undefined, 'not connected yet: plain code would be shown, so say nothing');
  const registered = once(server.events, 'change'); handlers.get('session_start')({}, ctx); await registered;
  // Registration is complete only after the connector receives its ACK.
  for (let i = 0; i < 100 && !hook({ systemPrompt: 'BASE' }); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const result = hook({ systemPrompt: 'BASE' });
  assert.ok(result.systemPrompt.startsWith('BASE\n\n<webui_openui>\n'));
  assert.ok(result.systemPrompt.includes('language `openui`'), 'names the fence language');
  assert.ok(result.systemPrompt.includes('Metric(label: string'), 'lists the real components');
  assert.equal(hook({ systemPrompt: result.systemPrompt }), undefined, 'never appended twice');
  assert.equal(hook({}), undefined); assert.equal(hook({ systemPrompt: 7 }), undefined);
  assert.ok(OPENUI_GUIDE.length < 24000, 'guide stays bounded (it is part of every connected turn)');
  // Blocks in the chat reach the dashboard tools, so the agent must be told how; it must never be told they cannot.
  assert.doesNotMatch(OPENUI_GUIDE, /cannot fetch data or call tools/, 'the guide must not deny the tools');
  assert.match(OPENUI_GUIDE, /Query\("<tool>"/); assert.match(OPENUI_GUIDE, /Mutation\("<tool>"/); assert.match(OPENUI_GUIDE, /mcp__<server>__<tool>/);
  assert.match(OPENUI_GUIDE, /Btn\(label: string, action\?: ActionExpression\)/, 'the button is advertised under its real name');
  assert.match(OPENUI_GUIDE, /never offer to build one/);
  assert.match(OPENUI_GUIDE, /## Query — Live Data Fetching/); assert.match(OPENUI_GUIDE, /## Mutation — Write Operations/); assert.match(OPENUI_GUIDE, /## Action — Button Behavior/, 'the generated sections for tools are present');
  assert.doesNotMatch(OPENUI_GUIDE, /Interactive Filters|## Forms/, 'no sections for components this library does not have');
  // Every example in the guide must be something the chat can render: no components/steps/variables of a bigger kit.
  assert.doesNotMatch(OPENUI_GUIDE.replaceAll('NOT `$metrics = Query(...)`', '').replaceAll('NOT `$result`', ''), /Button\(|TextContent\(|@Reset|@Set\b|@ToAssistant|@OpenUrl|\$\w+ = |, \$\w+[,}\)]/, 'no unsupported example syntax');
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
