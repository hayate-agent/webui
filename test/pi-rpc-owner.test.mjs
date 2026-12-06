import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { RpcOwner } from '../pi-adapter/rpc-owner.mjs';

test('RPC owner starts an ephemeral preview with the configured executable and directory', () => {
 const child = new EventEmitter();
 child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
 let launch;
 const owner = new RpcOwner({ cwd: '/tmp/project', executable: '/opt/custom-pi', noSession: true, spawnProcess: (...args) => { launch = args; return child; } });
 assert.equal(launch[0], '/opt/custom-pi');
 assert.deepEqual(launch[1].slice(0, 3), ['--mode', 'rpc', '--extension']);
 assert.ok(launch[1][3].endsWith('/pi-adapter/rpc-commands.mjs'));
 assert.equal(launch[1][4], '--no-session');
 assert.equal(launch[2].cwd, '/tmp/project');
 owner.fail();
});

test('native RPC reload waits for a receipt, fences concurrent writes and reports handler errors', async () => {
 const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child });
 const sent = []; child.stdin.on('data', data => sent.push(JSON.parse(data.toString())));
 for (const fail of [false, true]) {
  const operation = owner.command('reload');
  assert.equal(sent.at(-1).message, '/webui-rpc-reload');
  await assert.rejects(owner.command('reload'), /reload in progress/);
  await assert.rejects(owner.command('prompt', { message: 'race', streamingBehavior: 'steer' }), /reload in progress/);
  if (fail) child.stdout.write(JSON.stringify({ type: 'extension_error', extensionPath: 'command:webui-rpc-reload', error: 'Native fixture failure' }) + '\n');
  child.stdout.write(JSON.stringify({ type: 'response', id: sent.at(-1).id, success: true, data: { disposition: 'handled' } }) + '\n');
  if (fail) await assert.rejects(operation, /reload failed/);
  else assert.deepEqual(await operation, { accepted: true, operation: 'reload', completion: 'completed' });
  assert.equal(owner.busy, false);
 }
 owner.fail();
});

test('late native reload receipt releases reservation after the caller times out', async () => {
 const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child });
 const sent = []; child.stdin.on('data', data => sent.push(JSON.parse(data.toString())));
 await assert.rejects(owner.command('reload', {}, 5), /timed out/);
 assert.equal(owner.reloadReserved, true);
 child.stdout.write(JSON.stringify({ type: 'response', id: sent.at(-1).id, success: true, data: { disposition: 'handled' } }) + '\n');
 assert.equal(owner.reloadReserved, false);
 assert.equal(owner.busy, false);
 const next = owner.command('prompt', { message: 'Continue' });
 child.stdout.write(JSON.stringify({ type: 'response', id: sent.at(-1).id, success: true, data: { disposition: 'handled' } }) + '\n');
 await next; owner.fail();
});

test('RPC owner reserves busy status before prompt response and refuses ambiguous concurrent input', async () => {
 const child = new EventEmitter();
 child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
 const owner = new RpcOwner({ cwd: '/tmp', spawnProcess: () => child });
 const commands = []; child.stdin.on('data', data => commands.push(JSON.parse(data.toString())));
 const first = owner.command('prompt', { message: 'first' });
 await assert.rejects(owner.command('prompt', { message: 'ambiguous' }), /choose steer/);
 assert.equal(commands.length, 1);
 child.stdout.write(JSON.stringify({ type: 'response', id: commands[0].id, success: true, data: { disposition: 'started' } }) + '\n');
 await first;
 const steer = owner.command('prompt', { message: 'explicit', streamingBehavior: 'steer' });
 child.stdout.write(JSON.stringify({ type: 'response', id: commands[1].id, success: true, data: { disposition: 'queued' } }) + '\n'); await steer;
 child.stdout.write('{"type":"agent_settled"}\n'); assert.equal(owner.busy, false);
 for (const startsWork of [false, true]) {
  const handled = owner.command('prompt', { message: '/status' });
  const command = commands.at(-1);
  if (startsWork) child.stdout.write('{"type":"agent_start"}\n');
  child.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: { disposition: 'handled' } }) + '\n');
  await handled;
  assert.equal(owner.busy, startsWork, 'handled commands release their reservation without clearing an actual run');
  assert.equal(owner.promptReservation, undefined);
  if (startsWork) child.stdout.write('{"type":"agent_settled"}\n');
 }
 owner.fail();
});
