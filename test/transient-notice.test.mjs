import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTransientNotice, NOTICE_SECONDS } from '../dashboard/public/transient-notice.js';

function clock() {
  let now = 0, next = 1; const timers = new Map();
  return {
    schedule: (fn, ms) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    cancel: id => { timers.delete(id); },
    advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } },
    get pending() { return timers.size; },
  };
}
const make = options => { const c = clock(), shown = []; const n = createTransientNotice({ apply: text => shown.push(text), schedule: c.schedule, cancel: c.cancel, ...options }); return { c, n, shown, last: () => shown.at(-1) }; };

test('a notice that is not blocking disappears by itself', () => {
  const { c, n, last } = make();
  n.show('The fork failed.'); assert.equal(last(), 'The fork failed.');
  c.advance(NOTICE_SECONDS * 1000 - 1); assert.equal(last(), 'The fork failed.', 'still readable just before the end');
  c.advance(1); assert.equal(last(), '', 'gone after the time'); assert.equal(c.pending, 0);
});
test('a status that ends on its own (sticky) stays until it is cleared', () => {
  const { c, n, last } = make();
  n.show('Workspace connection interrupted; reconnecting without resubmitting work.', { sticky: true });
  c.advance(10 * 60 * 1000); assert.match(last(), /interrupted/);
  n.show(''); assert.equal(last(), '');
});
test('a newer notice restarts the time and the older timer never clears the newer text', () => {
  const { c, n, last } = make();
  n.show('first'); c.advance(6000); n.show('second'); c.advance(6000);
  assert.equal(last(), 'second', 'the first timer would have fired by now');
  c.advance(2000); assert.equal(last(), '');
});
test('while the pointer is on a notice it stays; it leaves after the pointer has left', () => {
  const { c, n, last } = make();
  n.show('Copy this error text'); n.hold(); c.advance(60000); assert.equal(last(), 'Copy this error text');
  n.release(); c.advance(NOTICE_SECONDS * 1000); assert.equal(last(), '');
});
test('releasing a sticky status or an empty notice arms nothing', () => {
  const { c, n } = make();
  n.show('status', { sticky: true }); n.hold(); n.release(); assert.equal(c.pending, 0);
  n.show(''); n.hold(); n.release(); assert.equal(c.pending, 0);
});
test('long messages stay longer', () => {
  const { c, n, last } = make();
  const long = 'x'.repeat(280); n.show(long);
  c.advance(NOTICE_SECONDS * 1000); assert.equal(last(), long, 'a long message outlasts the base time');
  c.advance(60000); assert.equal(last(), '');
});
