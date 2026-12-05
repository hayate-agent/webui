import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supportsImageDraft } from '../dashboard/public/image-capability.js';

test('new local and remote chat drafts accept images before a stream exists', () => {
  const base = { state: { streams: [] }, agentSnapshots: new Map() };
  assert.equal(supportsImageDraft(base), true);
  assert.equal(supportsImageDraft({ ...base, browsingAgent: 'remote' }), true);
});

test('existing local and remote chats require their own advertised image feature', () => {
  const state = { streams: [{ id: 'yes', features: ['image-prompt-v1'] }, { id: 'no', features: [] }] };
  const agentSnapshots = new Map([['agent', state]]);
  for (const [id, expected] of [['yes', true], ['no', false], ['missing', false]]) {
    assert.equal(supportsImageDraft({ streamId: id, state, agentSnapshots }), expected);
    assert.equal(supportsImageDraft({ remoteSelection: { agentId: 'agent', streamId: id }, state, agentSnapshots }), expected);
  }
});
