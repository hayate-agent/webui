import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choiceToSend, modelOutcome, readBackOutcome, handoverMessage } from '../dashboard/public/new-chat-model.js';
import { createMediaDrafts } from '../dashboard/public/media-drafts.js';

test('only string fields of a new-chat choice are sent', () => {
  assert.deepEqual(choiceToSend({ model: 'b/two', thinking: null }), { model: 'b/two' });
  assert.deepEqual(choiceToSend(null), {});
});

test('authoritative chat state classifies the uncertain apply', () => {
  const wanted = { model: 'b/two', thinking: 'high' };
  assert.equal(modelOutcome(wanted, { model: 'b/two', thinking: 'high' }), 'confirmed');
  assert.equal(modelOutcome(wanted, { model: 'a/one', thinking: 'high' }), 'differs');
  assert.equal(modelOutcome(wanted, { model: 'b/two', thinking: 'low' }), 'differs');
  assert.equal(modelOutcome(wanted, { model: 'b/two', thinking: null }), 'unknown', 'an unreported chosen field is not proof');
  assert.equal(modelOutcome(wanted, undefined), 'unknown', 'a failed read is unknown, never confirmed');
  assert.equal(modelOutcome({ model: 'b/two', thinking: null }, { model: 'b/two', thinking: 'low' }), 'confirmed', 'unchosen fields are ignored');
});

test('a read back never confirms: a matching read is only unverified, a difference still shows', () => {
  const wanted = { model: 'b/two', thinking: 'high' };
  assert.equal(readBackOutcome(wanted, { model: 'b/two', thinking: 'high' }), 'unverified', 'an echoed request is not proof of application');
  assert.equal(readBackOutcome(wanted, { model: 'a/one', thinking: 'high' }), 'differs');
  assert.equal(readBackOutcome(wanted, undefined), 'unknown');
  assert.match(handoverMessage('unverified', wanted, wanted), /did not confirm that this choice was applied.*not applied again and nothing was sent/);
});

test('handover notices name the real and chosen state and promise no automatic retry', () => {
  const differs = handoverMessage('differs', { model: 'b/two', thinking: 'low' }, { model: 'a/one', thinking: 'low' });
  assert.match(differs, /runs a\/one · low, not the chosen b\/two · low/);
  assert.match(handoverMessage('unknown', { model: 'b/two' }), /could not be confirmed/);
  assert.match(handoverMessage('refused', { model: 'b/two' }), /refused/);
  for (const text of [differs, handoverMessage('unknown', {})]) assert.match(text, /not applied again and nothing was sent/);
});

test('media drafts move to another key unchanged', () => {
  globalThis.URL.createObjectURL ??= () => 'blob:x'; globalThis.URL.revokeObjectURL ??= () => {};
  const drafts = createMediaDrafts();
  const [item] = drafts.add('new', [new File(['x'], 'a.png', { type: 'image/png' })]);
  drafts.move('new', 'chat');
  assert.deepEqual(drafts.list('new'), []);
  assert.deepEqual(drafts.list('chat').map(entry => entry.id), [item.id], 'same identity, so a later send is the same submission');
});
