import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortChats, sortOf, customOrderOf, dormantHours, hasOwnDormant, isDormant, splitDormant, nextDormantAt, reorder, parseHours, chatKey, activityOf, SORT_MODES } from '../dashboard/public/chat-order.js';
import { sanitize, applyLocal, DEFAULTS } from '../dashboard/public/preferences.js';

const H = 3600 * 1000, NOW = 1_800_000_000_000;
const chats = [
  { id: 'a', createdAt: NOW - 10 * H, updatedAt: NOW - 1 * H },
  { id: 'b', createdAt: NOW - 30 * H, updatedAt: NOW - 2 * H },
  { id: 'c', createdAt: NOW - 20 * H, updatedAt: NOW - 50 * H },
  { id: 'd', createdAt: NOW - 5 * H },
];
const ids = list => list.map(item => item.id).join('');

test('the five sort orders', () => {
  assert.deepEqual(SORT_MODES.map(item => item.value), ['activity', 'activity-oldest', 'newest', 'oldest', 'custom']);
  assert.equal(ids(sortChats(chats, 'activity')), 'abdc', 'latest activity first; a chat without update counts by its creation');
  assert.equal(ids(sortChats(chats, 'activity-oldest')), 'cdba');
  assert.equal(ids(sortChats(chats, 'newest')), 'dacb');
  assert.equal(ids(sortChats(chats, 'oldest')), 'bcad');
  assert.equal(ids(sortChats(chats, 'nonsense')), 'abdc', 'an unknown mode is the default');
});
test('sorting never changes its input and never depends on the input order', () => {
  const copy = JSON.stringify(chats);
  assert.equal(ids(sortChats([...chats].reverse(), 'newest')), ids(sortChats(chats, 'newest')));
  sortChats(chats, 'oldest'); assert.equal(JSON.stringify(chats), copy);
  assert.equal(ids(sortChats([{ id: 'y', updatedAt: 5 }, { id: 'x', updatedAt: 5 }], 'activity')), 'xy', 'ties break by id');
});
test('custom: the stored order first, chats not in it after, newest first', () => {
  const order = [chatKey('akira', 'c'), chatKey('akira', 'a'), chatKey('akira', 'gone')];
  assert.equal(ids(sortChats(chats, 'custom', { agentId: 'akira', order })), 'cadb', 'c, a from the list; then d and b by creation, newest first');
  assert.equal(ids(sortChats(chats, 'custom', { agentId: 'akira', order: [] })), 'dacb');
  assert.equal(ids(sortChats(chats, 'custom', { agentId: 'pi', order })), 'dacb', 'the list of another agent does not apply');
});
test('preferences: sort and order per agent, defaults', () => {
  assert.equal(sortOf(DEFAULTS, 'akira'), 'activity');
  const prefs = applyLocal(DEFAULTS, { sort: { agent: 'akira', mode: 'custom' }, order: { agent: 'akira', keys: [chatKey('akira', '2')] } });
  assert.equal(sortOf(prefs, 'akira'), 'custom'); assert.equal(sortOf(prefs, 'pi'), 'activity');
  assert.deepEqual(customOrderOf(prefs, 'akira'), ['chat:akira:2']); assert.deepEqual(customOrderOf(prefs, 'pi'), []);
  assert.equal(sortOf(applyLocal(prefs, { sort: { agent: 'akira', mode: 'activity' } }), 'akira'), 'activity');
  assert.equal(sortOf(sanitize({ sort: { akira: 'sideways', pi: 'oldest' } }), 'akira'), 'activity');
  assert.equal(sortOf(sanitize({ sort: { akira: 'sideways', pi: 'oldest' } }), 'pi'), 'oldest');
  assert.equal(sortOf(undefined, undefined), 'activity');
});
test('a hostile agent id cannot reach the prototype', () => {
  const json = '{"sort":{"__proto__":"oldest"},"order":{"__proto__":["chat:__proto__:1"]},"dormant":{"hours":5,"agents":{"__proto__":3}}}';
  const prefs = sanitize(JSON.parse(json));
  assert.equal({}.oldest, undefined); assert.deepEqual(prefs.sort, {}); assert.deepEqual(prefs.order, {}); assert.deepEqual(prefs.dormant, { hours: 5, agents: {} });
  assert.deepEqual(applyLocal(DEFAULTS, { sort: { agent: '__proto__', mode: 'oldest' } }).sort, {});
});
test('order keeps only chats of that agent, once each', () => {
  const prefs = sanitize({ order: { akira: ['chat:akira:1', 'chat:pi:2', 'chat:akira:1', 'project:akira:3', 'chat:akira:4'] } });
  assert.deepEqual(prefs.order, { akira: ['chat:akira:1', 'chat:akira:4'] });
});

test('dormant interval: central default, override per agent, 0 = never', () => {
  assert.equal(dormantHours(DEFAULTS, 'akira'), 24);
  const central = applyLocal(DEFAULTS, { dormant: { agent: null, hours: 48 } });
  assert.equal(dormantHours(central, 'akira'), 48);
  const own = applyLocal(central, { dormant: { agent: 'akira', hours: 6 } });
  assert.equal(dormantHours(own, 'akira'), 6); assert.equal(dormantHours(own, 'pi'), 48); assert.ok(hasOwnDormant(own, 'akira')); assert.ok(!hasOwnDormant(own, 'pi'));
  assert.equal(dormantHours(applyLocal(own, { dormant: { agent: 'akira', hours: 0 } }), 'akira'), 0);
  const back = applyLocal(own, { dormant: { agent: 'akira', hours: null } });
  assert.equal(dormantHours(back, 'akira'), 48, 'null = back to the central default'); assert.ok(!hasOwnDormant(back, 'akira'));
  assert.equal(dormantHours(undefined, undefined), 24);
  assert.deepEqual(sanitize({ dormant: { hours: -3, agents: { a: 1.5, b: 'x', c: 9999999 } } }).dormant, { hours: 24, agents: {} });
});
test('a chat is dormant after the interval; never when 0, busy, unread or kept', () => {
  assert.ok(isDormant({ id: 'x', updatedAt: NOW - 24 * H }, 24, NOW), 'exactly the interval');
  assert.ok(!isDormant({ id: 'x', updatedAt: NOW - 24 * H + 1 }, 24, NOW));
  assert.ok(!isDormant({ id: 'x', updatedAt: NOW - 999 * H }, 0, NOW), '0 = never');
  assert.ok(!isDormant({ id: 'x', updatedAt: NOW - 99 * H, busy: true }, 24, NOW)); assert.ok(!isDormant({ id: 'x', updatedAt: NOW - 99 * H, unread: true }, 24, NOW));
  assert.ok(!isDormant({ id: 'x', updatedAt: NOW - 99 * H }, 24, NOW, true), 'the open chat stays');
  assert.ok(!isDormant({ id: 'x' }, 24, NOW), 'no time at all: stays where it is');
  assert.ok(!isDormant({ id: 'x', updatedAt: 1_700_000_000 }, 24, NOW), 'a time in SECONDS proves nothing: stays where it is');
  assert.ok(!isDormant({ id: 'x', updatedAt: 2 }, 24, NOW));
  assert.equal(nextDormantAt([{ id: 'x', updatedAt: 1_700_000_000 }], 24, NOW), undefined);
  assert.equal(activityOf({ createdAt: 7 }), 7);
});
test('splitDormant keeps the order of both parts and nothing is lost', () => {
  const sorted = sortChats(chats, 'activity');
  const { active, dormant } = splitDormant(sorted, 24, { now: NOW });
  assert.equal(ids(active), 'abd'); assert.equal(ids(dormant), 'c'); assert.equal(active.length + dormant.length, chats.length);
  assert.equal(ids(splitDormant(sorted, 24, { now: NOW, keep: stream => stream.id === 'c' }).dormant), '', 'the open chat is kept active');
  assert.equal(ids(splitDormant(sorted, 0, { now: NOW }).active), 'abdc');
});
test('nextDormantAt: when the list has to be drawn again', () => {
  assert.equal(nextDormantAt(chats, 24, NOW), NOW + 19 * H, 'chat d (only its creation is known) is the next to rest');
  assert.equal(nextDormantAt(chats, 0, NOW), undefined); assert.equal(nextDormantAt([{ id: 'z', updatedAt: NOW - 99 * H }], 24, NOW), undefined);
});

test('reorder: drop in front of another chat, or last; the unshown ones keep their place after', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => chatKey('x', id));
  assert.deepEqual(reorder([a, b, c], c, a), [c, a, b]);
  assert.deepEqual(reorder([a, b, c], a, null), [b, c, a]);
  assert.equal(reorder([a, b, c], b, b), undefined, 'onto itself'); assert.equal(reorder([a, b, c], b, c), undefined, 'already there');
  assert.deepEqual(reorder([a, b, c], b, null), [a, c, b]);
  assert.equal(reorder([a, b], d, a), undefined, 'not a shown chat'); assert.equal(reorder([a, b], a, d), undefined, 'target not shown');
  assert.deepEqual(reorder([a, b], b, a, [d, a, c]), [b, a, d, c], 'hidden/dormant ones stay in their order, after the shown');
});
test('hours typed in the settings', () => {
  assert.equal(parseHours('24'), 24); assert.equal(parseHours(' 0 '), 0); assert.equal(parseHours('8760'), 8760);
  for (const bad of ['', '-1', '1.5', '9999', 'abc', '8761', '1e3', null, undefined]) assert.equal(parseHours(bad), undefined, String(bad));
});
