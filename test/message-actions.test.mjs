import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reactionsOf, actionsFor, hasActions, quotedText, quoteOf, replyTarget, withReply, splitReply, QUOTE_LIMIT } from '../dashboard/public/message-actions.js';

test('Reply and Copy exist for every agent; Forward and Delete only where the neutral feature is announced', () => {
  assert.deepEqual(actionsFor(undefined), ['reply', 'copy']);
  assert.deepEqual(actionsFor(['fork-from-message-v1']), ['reply', 'copy'], 'the old fork feature is not forwarding from any message');
  assert.deepEqual(actionsFor(['fork-at-message-v1']), ['reply', 'forward', 'copy']);
  assert.deepEqual(actionsFor(['rewind-from-message-v1']), ['reply', 'copy', 'delete']);
  assert.deepEqual(actionsFor(['fork-at-message-v1', 'rewind-from-message-v1']), ['reply', 'forward', 'copy', 'delete']);
});

test('only real conversation messages carry actions', () => {
  assert.equal(hasActions({ id: 'a', role: 'assistant', text: 'x' }), true);
  assert.equal(hasActions({ id: 'u', role: 'user', text: 'x' }), true);
  assert.equal(hasActions({ id: 'r', role: 'toolResult', text: 'x' }), false);
  assert.equal(hasActions({ id: 'live-answer', role: 'assistant', live: true }), false);
  assert.equal(hasActions({ id: 'pending:1', role: 'user', pendingReceipt: {} }), false);
  assert.equal(hasActions({ role: 'assistant', text: 'no id' }), false);
  assert.equal(hasActions(undefined), false);
});

test('a thinking-only message quotes its thinking, any other its text', () => {
  assert.equal(quotedText({ text: '', thinking: 'Let me think' }), 'Let me think');
  assert.equal(quotedText({ text: 'Answer', thinking: 'Hidden' }), 'Answer');
  assert.equal(quotedText({ text: '   ', thinking: 'T' }), 'T');
  assert.equal(quotedText({}), '');
});

test('Reply remembers the WHOLE message, not a part of it', () => {
  const long = 'Absatz eins.\n\n' + 'x'.repeat(4000) + '\nletzte Zeile';
  assert.equal(replyTarget({ id: 'a', role: 'assistant', text: long }).text, long, 'every character, long messages too');
  assert.deepEqual(replyTarget({ id: 'a', role: 'assistant', text: 'Hi' }), { id: 'a', role: 'assistant', text: 'Hi' });
  assert.equal(replyTarget({ id: 'u', role: 'user', text: 'Hi' }).role, 'user');
  assert.equal(replyTarget({ id: 'a', role: 'assistant', text: '', images: [{}] }), undefined, 'an image-only message has nothing to quote');
  assert.equal(replyTarget({ role: 'assistant', text: 'no id' }), undefined);
  assert.equal(replyTarget({ id: 't', role: 'assistant', text: '', thinking: 'T' }).text, 'T', 'a thinking-only message is quoted by its thinking');
});

test('what is sent: the whole quote as a markdown quote, a blank line, then what was typed; commands stay commands', () => {
  assert.equal(withReply('Ja', { text: 'one\n\ntwo' }), '> one\n>\n> two\n\nJa');
  assert.equal(withReply('Ja', undefined), 'Ja');
  assert.equal(withReply('/stop', { text: 'one' }), '/stop', 'a command carries no quote');
  assert.equal(withReply('  /status', { text: 'one' }), '  /status');
  const long = 'y'.repeat(QUOTE_LIMIT + 50);
  assert.equal(withReply('x', replyTarget({ id: 'a', text: long })).length, 2 + QUOTE_LIMIT + 2 + 1, 'only an absurd size is cut');
});

test('a sent message splits back into the quote bar and its text', () => {
  const sent = withReply('Ja, genau', { text: 'one\n\ntwo' });
  assert.deepEqual(splitReply(sent), { quote: 'one\n\ntwo', body: 'Ja, genau' });
  assert.deepEqual(splitReply('plain'), { quote: '', body: 'plain' });
  assert.deepEqual(splitReply('> I typed this quote myself\nand went on'), { quote: '', body: '> I typed this quote myself\nand went on' }, 'no blank line after it: it is my own text');
  assert.deepEqual(splitReply('> only a quote'), { quote: 'only a quote', body: '' });
  assert.deepEqual(splitReply(undefined), { quote: '', body: '' });
});

import { copyable, shownActions, copyText, copyToClipboard } from '../dashboard/public/message-actions.js';
test('Copy is offered everywhere, also without any agent feature', () => {
  assert.deepEqual(actionsFor(undefined), ['reply', 'copy']);
  assert.deepEqual(actionsFor(['fork-at-message-v1', 'rewind-from-message-v1']), ['reply', 'forward', 'copy', 'delete'], 'Copy sits between Forward and Delete');
});
test('Copy takes the whole text, not the bounded quote', () => {
  const long = 'x'.repeat(QUOTE_LIMIT + 500);
  assert.equal(copyText({ id: 'm', role: 'assistant', text: long }), long);
  assert.equal(copyText({ id: 'm', role: 'assistant', text: '', thinking: ' deep thought ' }), 'deep thought', 'a thinking-only message copies its thinking');
});
test('which messages show Copy', () => {
  const all = ['reply', 'forward', 'copy', 'delete'];
  assert.deepEqual(shownActions(all, { id: 'a', role: 'assistant', text: 'hi' }), all);
  assert.deepEqual(shownActions(all, { id: 'a', role: 'assistant', text: '', images: [{}] }), ['reply', 'forward', 'delete'], 'an image-only message has nothing to copy');
  assert.deepEqual(shownActions(all, { id: 't', role: 'toolResult', text: 'ls output' }), ['copy'], 'tool output: Copy alone');
  assert.deepEqual(shownActions(all, { id: 'live-answer', role: 'assistant', text: 'typing', live: true }), [], 'a placeholder carries nothing');
  assert.deepEqual(shownActions(all, { id: 'pending:1', role: 'user', text: 'sending' }), []);
  assert.equal(copyable({ id: 'a', role: 'assistant', text: '  ' }), false);
});
test('copyToClipboard: API first, textarea fallback, never throws', async () => {
  const written = [];
  assert.equal(await copyToClipboard('abc', { clipboard: { writeText: async text => { written.push(text); } }, doc: undefined }), true);
  assert.deepEqual(written, ['abc']);
  assert.equal(await copyToClipboard('', { clipboard: { writeText: async () => {} } }), false, 'nothing to copy');
  assert.equal(await copyToClipboard('abc', { clipboard: { writeText: async () => { throw new Error('refused'); } }, doc: undefined }), false, 'refused and no fallback: false, no throw');
  const calls = [];
  const holder = { setAttribute() {}, select() { calls.push('select'); }, setSelectionRange() {}, remove() { calls.push('remove'); }, value: '' };
  const doc = { body: { append() { calls.push('append'); } }, createElement: () => holder, activeElement: { focus() { calls.push('refocus'); } }, execCommand: command => { calls.push(command); return true; } };
  assert.equal(await copyToClipboard('fallback', { clipboard: { writeText: async () => { throw new Error('refused'); } }, doc }), true);
  assert.equal(holder.value, 'fallback');
  assert.deepEqual(calls, ['append', 'select', 'copy', 'remove', 'refocus'], 'field placed, selected, copied, removed, focus back');
});

test('the emoji action exists only where the agent announces reactions-v1, right after Reply', () => {
  assert.deepEqual(actionsFor(['reactions-v1']), ['reply', 'react', 'copy']);
  assert.deepEqual(actionsFor(['reactions-v1', 'fork-at-message-v1', 'rewind-from-message-v1']), ['reply', 'react', 'forward', 'copy', 'delete']);
  assert.equal(actionsFor(['fork-at-message-v1']).includes('react'), false);
  assert.equal(actionsFor(undefined).includes('react'), false);
});

test('an emoji is offered on the agent\'s messages only, not on my own', () => {
  const all = ['reply', 'react', 'forward', 'copy', 'delete'];
  assert.deepEqual(shownActions(all, { id: 'a', role: 'assistant', text: 'hi' }), all);
  assert.deepEqual(shownActions(all, { id: 'u', role: 'user', text: 'hi' }), ['reply', 'forward', 'copy', 'delete']);
});

test('reactionsOf lists each emoji once, in order, and ignores junk', () => {
  assert.deepEqual(reactionsOf({ reactions: [{ emoji: '🤔' }, { emoji: '👍' }, { emoji: '🤔' }, { emoji: 3 }, null, {}] }), ['🤔', '👍']);
  assert.deepEqual(reactionsOf({}), []); assert.deepEqual(reactionsOf(undefined), []); assert.deepEqual(reactionsOf({ reactions: 'x' }), []);
});
