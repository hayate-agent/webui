import test from 'node:test';
import assert from 'node:assert/strict';

import { classify, commits, SLOP, FLING } from '../dashboard/public/gesture-logic.js';
import { sendsOnEnter } from '../dashboard/public/enter-to-send.js';

test('a touch movement is undecided until it passes the slop, vertical movement always means scrolling', () => {
  assert.equal(classify(3, 4), undefined);
  assert.equal(classify(SLOP + 1, 0), 'horizontal');
  assert.equal(classify(0, SLOP + 1), 'scroll');
  assert.equal(classify(20, 18), 'scroll', 'diagonal movements scroll, never steal the gesture');
  assert.equal(classify(-30, 5), 'horizontal');
});

test('a drag commits when it went far enough or was flicked', () => {
  assert.equal(commits(120, 100, 0), true);
  assert.equal(commits(40, 100, 0.1), false);
  assert.equal(commits(40, 100, FLING), true, 'a quick flick commits');
  assert.equal(commits(SLOP, 100, 5), false, 'a twitch is not a flick');
});

test('Enter sends on a computer, makes a new line on a touch-only device', () => {
  const enter = { key: 'Enter', shiftKey: false, isComposing: false, altKey: false };
  assert.equal(sendsOnEnter(enter, false), true);
  assert.equal(sendsOnEnter(enter, true), false);
  assert.equal(sendsOnEnter({ ...enter, shiftKey: true }, false), false);
  assert.equal(sendsOnEnter({ ...enter, isComposing: true }, false), false);
  assert.equal(sendsOnEnter({ ...enter, key: 'a' }, false), false);
});
