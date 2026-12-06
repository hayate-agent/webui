import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitStartup } from '../dashboard/public/startup-request.js';
import { sidebarState } from '../dashboard/public/sidebar-state.js';

test('startup polls only readiness with the same creation identity, then returns once ready', async () => {
 const calls = [], notices = []; let n = 0;
 const input = { action: 'create', idempotencyKey: 'same-key', async: true };
 const result = await awaitStartup(async value => { calls.push(value); return ++n < 4 ? { status: 'starting' } : { status: 'ready', id: 'one' }; }, input, { sleep: async () => {}, notify: text => notices.push(text) });
 assert.equal(result.id, 'one'); assert.equal(calls.length, 4);
 assert.ok(calls.every(value => value === input)); assert.equal(notices.length, 3);
});

test('ambiguous transport failures and navigation never replay productive messages', async () => {
 let calls = 0;
 await assert.rejects(awaitStartup(async () => { calls++; throw Error('timeout'); }, {}), /timeout/);
 assert.equal(calls, 1);
 await assert.rejects(awaitStartup(async () => { calls++; }, {}, { current: () => false }), /nothing was resent/);
 assert.equal(calls, 1);
 await assert.rejects(awaitStartup(async () => ({ status: 'failed', code: 'startup-failed' }), {}), /No message was sent/);
});

test('sidebar signature excludes transcript and work but retains navigation-visible changes', () => {
 const huge = { toJSON() { throw Error('transcript serialized'); } };
 const source = { agent: 'PI', projects: [{ id: 'p', title: 'P' }], streams: [{ id: 's', title: 'Chat', messages: huge, activity: huge }], conversation: huge };
 const before = JSON.stringify(sidebarState(source));
 source.streams[0].messages = 'new text'; source.conversation = 'new transcript';
 assert.equal(JSON.stringify(sidebarState(source)), before);
 source.streams[0].unread = true;
 assert.notEqual(JSON.stringify(sidebarState(source)), before);
});
