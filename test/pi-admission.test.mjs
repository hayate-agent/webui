import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { RpcOwner } from '../pi-adapter/rpc-owner.mjs';
function fixture() {
 const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child }), commands = [];
 child.stdin.on('data', bytes => commands.push(JSON.parse(bytes)));
 const reply = (index, success, data = {}) => child.stdout.write(JSON.stringify({ type: 'response', id: commands[index].id, success, data }) + '\n');
 return { owner, child, commands, reply };
}
test('generic prompt failure is uncertain and fences queued idle messages', async () => {
 const { owner, child, commands, reply } = fixture();
 const rejected = assert.rejects(owner.command('prompt', { message: '/effect-then-error' }), /outcome unknown/);
 const queued = assert.rejects(owner.command('prompt', { message: 'queued', streamingBehavior: 'idle' }), /outcome may be unknown/);
 reply(0, false); await Promise.all([rejected, queued]);
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 assert.equal(commands.length, 1);
 await assert.rejects(owner.command('prompt', { message: 'later', streamingBehavior: 'idle' }), /unavailable/);
 owner.fail();
});
test('idle prompts wait for settlement and drain FIFO without streaming behavior', async () => {
 const { owner, child, commands, reply } = fixture();
 const first = owner.command('prompt', { message: 'first' });
 const second = owner.command('prompt', { message: 'second', streamingBehavior: 'idle' });
 const third = owner.command('prompt', { message: 'third', streamingBehavior: 'idle' });
 reply(0, true); await first; assert.equal(commands.length, 1);
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 assert.equal(commands[1].message, 'second'); assert.equal(commands[1].streamingBehavior, undefined);
 reply(1, true); await second; await new Promise(resolve => setImmediate(resolve)); assert.equal(commands.length, 2);
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 assert.equal(commands[2].message, 'third'); assert.equal(commands[2].streamingBehavior, undefined);
 reply(2, true); await third; owner.fail();
});
test('settlement before prompt acknowledgement does not release queued input', async () => {
 const { owner, child, commands, reply } = fixture();
 const first = owner.command('prompt', { message: 'first' });
 const queued = owner.command('prompt', { message: 'queued', streamingBehavior: 'idle' });
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 assert.equal(commands.length, 1);
 reply(0, true); await first;
 assert.equal(commands.length, 2); reply(1, true); await queued; owner.fail();
});
test('unknown prompt outcome rejects queue and never retries on settlement', async () => {
 const { owner, child, commands } = fixture();
 const first = assert.rejects(owner.command('prompt', { message: 'first' }, 10), /outcome unknown/);
 const queued = assert.rejects(owner.command('prompt', { message: 'queued', streamingBehavior: 'idle' }), /outcome may be unknown/);
 await first; await queued;
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 assert.equal(commands.length, 1);
 await assert.rejects(owner.command('prompt', { message: 'later', streamingBehavior: 'idle' }), /queue unavailable/); owner.fail();
});
test('disconnect rejects unsent idle prompts without replay', async () => {
 const { owner, child, commands } = fixture();
 const first = assert.rejects(owner.command('prompt', { message: 'first' }), /disconnected/);
 const queued = assert.rejects(owner.command('prompt', { message: 'queued', streamingBehavior: 'idle' }), /before queued/);
 child.emit('exit'); await first; await queued; assert.equal(commands.length, 1);
});
test('idle snapshot cannot erase prompt reservation before agent_start', async () => {
 const { owner, reply } = fixture();
 const first = owner.command('prompt', { message: 'first' }); reply(0, true, { disposition: 'started' }); await first;
 const snapshot = owner.snapshot(); reply(1, true, { isStreaming: false, isCompacting: false });
 await Promise.resolve(); reply(2, true, { entries: [], leafId: null }); await snapshot;
 assert.equal(owner.busy, true);
 await assert.rejects(owner.command('prompt', { message: 'second' }), /choose steer/); owner.fail();
});
