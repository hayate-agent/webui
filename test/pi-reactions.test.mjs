import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiReactions } from '../pi-adapter/reactions.mjs';
import { createPiService } from '../pi-adapter/service.mjs';

const nextId = () => 'sess-1';

test('PI reactions: annotate, wake only for non-acknowledging emoji, remove, persist, refuse bad input', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-react-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const wakes = [], events = [];
  const make = () => createPiReactions({ directory, log: { append: (...args) => events.push(args) },
    page: async (_id, cursor) => cursor ? { messages: [{ id: 'old', role: 'assistant', text: 'Older answer' }] } : { messages: [{ id: 'a1', role: 'assistant', text: 'Working   on\nit' }, { id: 'u1', role: 'user', text: 'Start' }], before: 'c1' },
    wake: async (id, text) => { wakes.push({ id, text }); } });
  const reactions = await make();
  const ack = await reactions.react('sess-1', { messageId: 'a1', emoji: '👍' });
  assert.deepEqual([ack.changed, ack.woke], [true, false], 'an acknowledging emoji only annotates');
  assert.equal(wakes.length, 0);
  const think = await reactions.react('sess-1', { messageId: 'a1', emoji: '🤔' });
  assert.deepEqual([think.changed, think.woke], [true, true]);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /^\[Reaction 🤔 on your message: "Working on it"\]/);
  assert.match(wakes[0].text, /NO_REPLY/);
  const again = await reactions.react('sess-1', { messageId: 'a1', emoji: '🤔' });
  assert.deepEqual([again.changed, again.woke], [false, false], 'the same emoji twice is idempotent and never wakes twice');
  assert.equal(wakes.length, 1);
  assert.deepEqual((await reactions.react('sess-1', { messageId: 'old', emoji: '🔥' })).reactions.map(row => row.emoji), ['🔥'], 'older pages are searched');
  assert.equal(wakes.length, 2, 'the emoji on the older message is delivered too');
  assert.equal(reactions.overlay('sess-1', { id: 'a1' }).reactions.length, 2);
  assert.equal(reactions.overlay('sess-1', { id: 'u1' }).reactions, undefined);
  const removed = await reactions.react('sess-1', { messageId: 'a1', emoji: '🤔', remove: true });
  assert.deepEqual([removed.changed, removed.woke], [true, false], 'taking a reaction back never wakes the agent');
  assert.equal(wakes.length, 2);
  assert.equal((await reactions.react('sess-1', { messageId: 'a1', emoji: '🤔', remove: true })).changed, false);
  assert.ok(events.length >= 3, 'every change is announced to the live stream');
  const restarted = await make();
  assert.deepEqual(restarted.overlay('sess-1', { id: 'a1' }).reactions.map(row => row.emoji), ['👍'], 'reactions survive a restart');
  for (const bad of [{ messageId: 'a1', emoji: 'x' }, { messageId: 'a1', emoji: '👍 ' }, { messageId: 'a1', emoji: '<b>' }, { messageId: 'nope', emoji: '👍' }, { messageId: '', emoji: '👍' }, { messageId: 'a1', emoji: '👍', remove: 'yes' }])
    await assert.rejects(restarted.react('sess-1', bad), /PI reaction unavailable/);
  await assert.rejects(restarted.react('../x', { messageId: 'a1', emoji: '👍' }), /PI reaction unavailable/);
  const failing = await createPiReactions({ directory, log: { append() {} }, page: async () => ({ messages: [{ id: 'a1', role: 'assistant', text: 'x' }] }), wake: async () => { throw Error('gone'); } });
  const unknown = await failing.react('sess-1', { messageId: 'a1', emoji: '😮' });
  assert.deepEqual([unknown.changed, unknown.woke, unknown.deliveryUnknown], [true, false, true], 'a failed delivery is reported, never retried');
  assert.equal(await failing.react('sess-1', { messageId: 'a1', emoji: '😮' }).then(r => r.changed), false);
  assert.ok(JSON.parse(await readFile(path.join(directory, 'pi-reactions.json'), 'utf8')).sessions['sess-1']);
});

test('PI reactions: at most 16 per message, only on user and assistant messages', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-react-lim-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const reactions = await createPiReactions({ directory, log: { append() {} }, wake: async () => {},
    page: async () => ({ messages: [{ id: 'a1', role: 'assistant', text: 'x' }, { id: 'r1', role: 'toolResult', text: 'output' }] }) });
  const emojis = ['😀', '😁', '😂', '😃', '😄', '😅', '😆', '😉', '😊', '😋', '😎', '😍', '😘', '😗', '😙', '😚'];
  for (const emoji of emojis) assert.equal((await reactions.react('s', { messageId: 'a1', emoji })).changed, true);
  await assert.rejects(reactions.react('s', { messageId: 'a1', emoji: '😜' }), /too many reactions/);
  assert.equal(reactions.overlay('s', { id: 'a1' }).reactions.length, 16);
  await assert.rejects(reactions.react('s', { messageId: 'r1', emoji: '👍' }), /message not found/, 'a tool result cannot carry a reaction');
});

test('PI service: /react stores the reaction, shows it on the read page and delivers the emoji as a follow-up', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-react-svc-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'session.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'sess-1', timestamp: '2026-12-02T11:00:00.000Z', cwd: directory },
    { type: 'message', id: 'e1', parentId: null, timestamp: '2026-12-02T11:00:00.000Z', message: { role: 'user', content: 'Start the job', timestamp: 1 } },
    { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-12-02T11:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it' }], timestamp: 2 } },
  ];
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const prompts = [];
  class Fake extends EventEmitter {
    id = nextId(); cwd = directory; dialogs = new Map();
    async ready() { return { sessionId: this.id }; }
    async snapshot() { return { entries: entries.slice(1), leafId: 'e2', busy: false, sessionFile: file }; }
    async command(type, data) {
      if (type === 'get_state') return { sessionFile: file, isStreaming: false, pendingMessageCount: 0 };
      if (type === 'get_entries') return { entries: [], leafId: 'e2' };
      if (type === 'prompt') prompts.push(data);
      return {};
    }
    async close() { this.emit('exit'); }
  }
  const service = await createPiService({ directory, roots: [directory], sessionRoots: [directory], makeRpc: () => new Fake() });
  t.after(() => service.stop());
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/pi/sessions', { cwd: directory })).status, 201);
  const react = (body, id = 'sess-1') => post(`/api/pi/sessions/${id}/react`, body);
  const thumbs = await react({ messageId: 'e2', emoji: '👍' });
  const thumbsBody = await thumbs.clone().text(); assert.equal(thumbs.status, 200, thumbsBody); assert.equal((await thumbs.json()).woke, false);
  assert.equal(prompts.length, 0, 'an acknowledging emoji sends nothing to PI');
  const think = await react({ messageId: 'e2', emoji: '🤔' });
  assert.equal(think.status, 200); assert.equal((await think.json()).woke, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].streamingBehavior, 'followUp', 'never interrupts running work');
  assert.match(prompts[0].message, /^\[Reaction 🤔 on your message: "Working on it"\]/);
  const page = await (await fetch(`${origin}/api/pi/sessions/sess-1?view=remote`)).json();
  const message = page.messages.find(row => row.id === 'e2');
  assert.deepEqual(message.reactions.map(row => row.emoji), ['👍', '🤔']);
  assert.equal(page.messages.find(row => row.id === 'e1').reactions, undefined);
  const taken = await react({ messageId: 'e2', emoji: '🤔', remove: true });
  assert.equal((await taken.json()).changed, true);
  assert.equal(prompts.length, 1);
  assert.equal((await react({ messageId: 'nope', emoji: '👍' })).status, 400);
  assert.equal((await react({ messageId: 'e2', emoji: 'abc' })).status, 400);
  assert.equal((await react({ messageId: 'e2', emoji: '👍' }, 'unknown-session')).status, 409);
});
