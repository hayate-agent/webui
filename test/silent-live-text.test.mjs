import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleLiveText } from '../dashboard/public/stream-state.js';

// Live on every Hayate agent: a finished answer followed (or preceded) by NO_REPLYNO_REPLY… in the live preview.
test('the silent-turn token is never shown as live text, whatever the agent sends', () => {
  assert.equal(visibleLiveText('NO_REPLY'), '');
  assert.equal(visibleLiveText('NO_REPLYNO_REPLYNO_REPLY'), '');
  assert.equal(visibleLiveText(' NO_REPLY \n NO_REPLY '), '');
  assert.equal(visibleLiveText('NO_REPLYNO_REPLYPR 124 ist gemergt.NO_REPLYNO_REPLY'), 'PR 124 ist gemergt.');
  assert.equal(visibleLiveText('Antwort.NO_REPLYNO_REPLY'), 'Antwort.');
  assert.equal(visibleLiveText('Normale Antwort'), 'Normale Antwort');
  assert.equal(visibleLiveText(undefined), '');
});
