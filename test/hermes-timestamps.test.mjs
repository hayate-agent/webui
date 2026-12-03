import test from 'node:test';
import assert from 'node:assert/strict';
import { message } from '../hermes-adapter/projection.mjs';
import { messageTime, clock } from '../dashboard/public/ui/message-time.js';

const iso = '2026-12-03T10:11:12.125Z';
const milliseconds = Date.parse(iso);
const row = timestamp => ({ id: 'native-message', role: 'assistant', content: 'Native answer', timestamp });

test('Hermes Unix seconds reach the WebUI as epoch milliseconds, not January 1970', () => {
 const projected = message(row(milliseconds / 1000));
 assert.equal(projected.timestamp, milliseconds);
 assert.equal(new Date(messageTime(projected)).toISOString(), iso);
 assert.equal(clock(messageTime(projected), new Date(iso)), clock(milliseconds, new Date(iso)));
 assert.equal(message(row(0)).timestamp, 0, 'Unix epoch is a valid explicit native time');
});

test('Hermes ISO timestamps stay intact and unavailable/invalid times are not invented', () => {
 assert.equal(message(row(iso)).timestamp, iso);
 for (const value of [undefined, null, '', 'not-a-date', NaN, Infinity, {}, true]) {
  assert.equal(Object.hasOwn(message(row(value)), 'timestamp'), false, String(value));
 }
});

test('Pi and Hayate millisecond timestamps retain their existing neutral display contract', () => {
 assert.equal(messageTime({ timestamp: milliseconds }), milliseconds);
 assert.equal(messageTime({ at: milliseconds }), milliseconds);
 assert.equal(new Date(messageTime({ timestamp: iso })).toISOString(), iso);
});
