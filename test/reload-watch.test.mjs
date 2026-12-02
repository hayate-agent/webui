import assert from 'node:assert/strict';
import test from 'node:test';
import { watchReload, SETTLE_MS, GIVE_UP_MS, POLL_MS } from '../dashboard/public/reload-watch.js';

// Virtual clock: the sleep advances time, so nothing really waits.
function clock(script) {
 let t = 0, calls = 0; const states = [];
 return { states, get calls() { return calls; }, run: (extra = {}) => watchReload({ streamId: 'c1', now: () => t, sleep: async ms => { t += ms; }, onState: s => states.push(s), list: async () => { const answer = script(t, calls++); if (answer instanceof Error) throw answer; return answer; }, ...extra }) };
}
const listed = (unavailable) => ({ streams: [{ id: 'c1', unavailable }] });

test('the notice ends as soon as the chat went away and is back', async () => {
 const c = clock(t => t < 3000 ? listed(false) : t < 6000 ? listed(true) : listed(false));
 assert.equal(await c.run(), 'back');
 assert.ok(c.states.includes('waiting'));
});
test('a chat that was never seen gone ends after the settle time, not at once and not never', async () => {
 const c = clock(() => listed(false));
 assert.equal(await c.run(), 'back');
 assert.ok(c.calls * POLL_MS >= SETTLE_MS, 'waited for the owner to possibly drop first');
});
test('a chat that does not come back is reported after the give-up time', async () => {
 const c = clock(() => ({ streams: [] }));
 assert.equal(await c.run(), 'gone');
 assert.ok(c.calls * POLL_MS <= GIVE_UP_MS + POLL_MS);
});
test('an unavailable chat is not "back"', async () => {
 const c = clock(() => listed(true));
 assert.equal(await c.run(), 'gone');
});
test('list errors count as gone, not as back', async () => {
 const c = clock(t => t < 5000 ? new Error('relay down') : listed(false));
 assert.equal(await c.run(), 'back');
 assert.ok(c.states.includes('waiting'));
});
test('cancelling stops the watch', async () => {
 const c = clock(() => listed(true)); let stop = false;
 const result = await c.run({ cancelled: () => stop, sleep: async () => { stop = true; } });
 assert.equal(result, 'cancelled');
});
