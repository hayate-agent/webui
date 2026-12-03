import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionsFor, hasActions, quotedText, quoteOf, replyDraft, QUOTE_LIMIT } from '../dashboard/public/message-actions.js';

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

test('the quote marks every line, keeps blank lines as a quote and is bounded', () => {
  assert.equal(quoteOf({ text: 'one\n\ntwo' }), '> one\n>\n> two');
  assert.equal(quoteOf({ text: '', images: [{}] }), '', 'an image-only message has nothing to quote');
  const long = quoteOf({ text: 'x'.repeat(QUOTE_LIMIT + 500) });
  assert.equal(long.length, 2 + QUOTE_LIMIT + 1); assert.ok(long.endsWith('…'));
});

test('Reply keeps what was typed and puts the quote below it', () => {
  assert.equal(replyDraft('', { text: 'Hi' }), '> Hi\n\n');
  assert.equal(replyDraft(undefined, { text: 'Hi' }), '> Hi\n\n');
  assert.equal(replyDraft('My note  \n', { text: 'Hi' }), 'My note\n\n> Hi\n\n');
  assert.equal(replyDraft('keep', { text: '' }), 'keep', 'nothing to quote: the draft is untouched');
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
