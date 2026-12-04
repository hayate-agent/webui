import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm, chmod, lstat, writeFile, readFile, symlink, rename, link, unlink } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createOwnerServer } from '../pi-adapter/owner-server.mjs';
import { recoverOwnerSocket } from '../pi-adapter/owner-socket-recovery.mjs';

const netstatHeader = 'Active LOCAL (UNIX) domain sockets\nAddress Type Recv-Q Send-Q Inode Conn Refs Nextref Addr\n';

test('closing the owner preserves a replacement at its socket path', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-close-replace-'));
 let server;
 try {
  server = await createOwnerServer(directory);
  await rename(server.socketPath, path.join(directory, 'original.sock'));
  await writeFile(server.socketPath, 'replacement');
  await server.close(); server = undefined;
  assert.equal(await readFile(path.join(directory, 'owners.sock'), 'utf8'), 'replacement');
 } finally {
  if (server) await server.close();
  await rm(directory, { recursive: true, force: true });
 }
});

test('closing the owner preserves a replacement symlink and its target', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-close-symlink-'));
 const target = path.join(directory, 'target');
 let server;
 try {
  server = await createOwnerServer(directory);
  await rename(server.socketPath, path.join(directory, 'original.sock'));
  await writeFile(target, 'untouched');
  await symlink(target, server.socketPath);
  await server.close(); server = undefined;
  assert.equal((await lstat(path.join(directory, 'owners.sock'))).isSymbolicLink(), true);
  assert.equal(await readFile(target, 'utf8'), 'untouched');
 } finally {
  if (server) await server.close();
  await rm(directory, { recursive: true, force: true });
 }
});

test('closing the owner preserves a replacement live listener', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-close-listener-'));
 const replacementPath = path.join(directory, 'replacement.sock');
 const replacement = net.createServer(peer => peer.end());
 let server;
 try {
  server = await createOwnerServer(directory);
  await rename(server.socketPath, path.join(directory, 'original.sock'));
  await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(replacementPath, resolve); });
  await rename(replacementPath, server.socketPath);
  const before = await lstat(server.socketPath);
  await server.close(); server = undefined;
  assert.equal((await lstat(path.join(directory, 'owners.sock'))).ino, before.ino);
  const peer = net.createConnection(path.join(directory, 'owners.sock'));
  try { await once(peer, 'connect'); } finally { peer.destroy(); }
 } finally {
  if (server) await server.close();
  if (replacement.listening) await new Promise(resolve => replacement.close(resolve));
  await rm(directory, { recursive: true, force: true });
 }
});

test('private dedicated service registers an owner and routes correlated commands', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-webui-'));
 const server = await createOwnerServer(directory);
 const peer = net.createConnection(server.socketPath); peer.setEncoding('utf8');
 try {
  await once(peer, 'connect');
  const ready = once(peer, 'data');
  peer.write(JSON.stringify({ type: 'register', sessionId: 'test-session', cwd: directory, name: 'Test' }) + '\n');
  assert.equal(JSON.parse((await ready)[0]).type, 'registered');
  assert.equal(server.list()[0].id, 'test-session');
  const incoming = once(peer, 'data');
  const result = server.command('test-session', 'snapshot');
  const command = JSON.parse((await incoming)[0]);
  peer.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: { busy: false } }) + '\n');
  assert.deepEqual(await result, { busy: false });
  await assert.rejects(server.command('test-session', 'bash'), /Unsupported/);
  await assert.rejects(server.command('missing', 'snapshot'), /no connected owner/);
 } finally { peer.destroy(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('legacy owner snapshot above 8 MiB remains connected for long sessions', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-large-'));
 const server = await createOwnerServer(directory);
 const peer = net.createConnection(server.socketPath); peer.setEncoding('utf8');
 try {
  await once(peer, 'connect'); const ready = once(peer, 'data');
  peer.write(JSON.stringify({ type: 'register', sessionId: 'long-session', cwd: directory }) + '\n'); await ready;
  const incoming = once(peer, 'data'); const result = server.command('long-session', 'snapshot');
  const duplicate = server.command('long-session', 'snapshot');
  assert.equal(duplicate, result, 'concurrent snapshot readers share one native command');
  const command = JSON.parse((await incoming)[0]);
  peer.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: { entries: [], padding: 'x'.repeat(9 * 1024 * 1024) } }) + '\n');
  assert.equal((await result).padding.length, 9 * 1024 * 1024);
  assert.equal(server.list()[0].id, 'long-session');
  await duplicate;
  const nextCommand = once(peer, 'data');
  const next = server.command('long-session', 'snapshot');
  assert.notEqual(next, result, 'completed snapshot is not cached across refreshes');
  const nextRecord = JSON.parse((await nextCommand)[0]);
  peer.write(JSON.stringify({ type: 'response', id: nextRecord.id, success: true, data: { busy: true } }) + '\n');
  assert.deepEqual(await next, { busy: true });
 } finally { peer.destroy(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('unsafe directory and second daemon are rejected without taking over socket', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-webui-'));
 try {
  await chmod(directory, 0o755);
  await assert.rejects(createOwnerServer(directory), /private/);
  await chmod(directory, 0o700);
  const server = await createOwnerServer(directory);
  try {
   const before = await lstat(server.socketPath);
   await assert.rejects(createOwnerServer(directory), /EADDRINUSE/);
   const after = await lstat(server.socketPath);
   assert.equal(after.ino, before.ino);
   assert.equal(after.dev, before.dev);
   const peer = net.createConnection(server.socketPath);
   try { await once(peer, 'connect'); } finally { peer.destroy(); }
  } finally { await server.close(); }
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('recovers socket and lock after owner process is killed', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-crash-'));
 const modulePath = fileURLToPath(new URL('../pi-adapter/owner-server.mjs', import.meta.url));
 const child = spawn(process.execPath, ['--input-type=module', '-e', `import { createOwnerServer } from ${JSON.stringify(modulePath)}; await createOwnerServer(process.argv[1]); console.log('ready');`, directory], { stdio: ['ignore', 'pipe', 'pipe'] });
 try {
  const ready = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('child exited before ready'); })]);
  assert.match(String(ready[0]), /ready/);
  child.kill('SIGKILL'); await once(child, 'exit');
  assert.equal((await lstat(path.join(directory, 'owners.sock'))).isSocket(), true);
  const server = await createOwnerServer(directory);
  await server.close();
  const reopened = await createOwnerServer(directory); await reopened.close();
 } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await rm(directory, { recursive: true, force: true }); }
});

test('recovers identity-only and published crash windows under the owner lock', async () => {
 const modulePath = fileURLToPath(new URL('../pi-adapter/owner-socket-recovery.mjs', import.meta.url));
 for (const published of [false, true]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-window-'));
  const script = `import net from 'node:net'; import { link, unlink } from 'node:fs/promises'; import path from 'node:path'; import { acquireOwnerLock } from ${JSON.stringify(modulePath)};
   const d = process.argv[1]; const release = await acquireOwnerLock(d); const s = net.createServer();
   const p = path.join(d, '.bound'); await new Promise(r => s.listen(p, r));
   await link(p, path.join(d, 'owners.sock.identity'));
   if (process.argv[2] === 'yes') await link(p, path.join(d, 'owners.sock'));
   await unlink(p); console.log('ready'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, directory, published ? 'yes' : 'no'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
   await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('child exited before ready'); })]);
   child.kill('SIGKILL'); await once(child, 'exit');
   assert.ok((await lstat(path.join(directory, 'owners.sock.identity'))).isSocket());
   const server = await createOwnerServer(directory);
   const current = await lstat(server.socketPath), marker = await lstat(path.join(directory, 'owners.sock.identity'));
   assert.equal(marker.ino, current.ino);
   await server.close();
   await assert.rejects(lstat(path.join(directory, 'owners.sock.identity')), { code: 'ENOENT' });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await rm(directory, { recursive: true, force: true }); }
 }
});

test('refuses regular files and symlinks without changing them', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-file-'));
 const socketPath = path.join(directory, 'owners.sock');
 try {
  await writeFile(socketPath, 'keep');
  await assert.rejects(createOwnerServer(directory), /not a same-user socket/);
  assert.equal(await readFile(socketPath, 'utf8'), 'keep');
  await rm(socketPath); await symlink('missing', socketPath);
  await assert.rejects(createOwnerServer(directory), /not a same-user socket/);
  assert.equal((await lstat(socketPath)).isSymbolicLink(), true);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('recovery fails closed on probe errors and a replaced socket', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-probe-'));
 const socketPath = path.join(directory, 'owners.sock');
 const listener = net.createServer();
 try {
  await new Promise(resolve => listener.listen(socketPath, resolve));
  for (const code of ['ETIMEDOUT', 'EAGAIN', 'EACCES']) {
   const before = await lstat(socketPath);
   await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => { throw Object.assign(Error(code), { code }); } }), { code });
   assert.equal((await lstat(socketPath)).ino, before.ino);
  }
  let calls = 0;
  const real = await lstat(socketPath);
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout: netstatHeader }), inspect: async () => ++calls === 1 ? real : { ...real, ino: real.ino + 1, isSocket: () => true } }), /changed during recovery/);
  assert.equal((await lstat(socketPath)).ino, real.ino);
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('macOS recovery fails closed when netstat or a potential listed alias is inaccessible', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-list-'));
 const socketPath = path.join(directory, 'owners.sock');
 const listener = net.createServer();
 try {
  await new Promise(resolve => listener.listen(socketPath, resolve));
  const before = await lstat(socketPath);
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => { throw Error('netstat failed'); } }), /netstat failed/);
  assert.equal((await lstat(socketPath)).ino, before.ino);
  for (const stdout of ['', 'unexpected output\n', 'Active LOCAL (UNIX) domain sockets\n']) {
   await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout }) }), /unexpected netstat output/);
   assert.equal((await lstat(socketPath)).ino, before.ino);
  }
  for (const stdout of [netstatHeader + 'corrupt row\n', 'unexpected line\n' + netstatHeader]) {
   await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout }) }), /unexpected netstat (row|output)/);
   assert.equal((await lstat(socketPath)).ino, before.ino);
  }
  const output = netstatHeader + 'a stream 0 0 0 0 0 0 /inaccessible/owners.sock\n';
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout: output }), inspect: async name => { if (name === socketPath) return lstat(name); throw Object.assign(Error('inaccessible'), { code: 'EACCES' }); } }), { code: 'EACCES' });
  assert.equal((await lstat(socketPath)).ino, before.ino);
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout: output }), inspect: async name => { if (name === socketPath) return lstat(name); throw Object.assign(Error('vanished'), { code: 'ENOENT' }); } }), { code: 'EADDRINUSE' });
  assert.equal((await lstat(socketPath)).ino, before.ino, 'a vanished kernel-listed name never permits unlinking the live owner');
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('macOS leaves an unverified legacy socket when a listed path is inaccessible', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-inaccessible-'));
 const socketPath = path.join(directory, 'owners.sock');
 const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(process.argv[1], () => console.log('ready'))`, socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
 try {
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('child exited before ready'); })]);
  child.kill('SIGKILL'); await once(child, 'exit');
  const output = netstatHeader + 'a stream 0 0 0 0 0 0 /root-only/unrelated.sock\n';
  const before = await lstat(socketPath);
  await assert.rejects(recoverOwnerSocket(socketPath, {
   runNetstat: async () => ({ stdout: output }),
   inspect: async name => {
    if (name === '/root-only/unrelated.sock') throw Object.assign(Error('inaccessible'), { code: 'EACCES' });
    return lstat(name);
   },
  }), { code: 'EACCES' });
  assert.equal((await lstat(socketPath)).ino, before.ino);
 } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await rm(directory, { recursive: true, force: true }); }
});

test('macOS rejects an unrelated identity link and preserves a live listener', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-identity-mismatch-'));
 const socketPath = path.join(directory, 'owners.sock');
 const marker = path.join(directory, 'owners.sock.identity');
 const listener = net.createServer(), other = net.createServer();
 try {
  await new Promise(resolve => listener.listen(socketPath, resolve));
  await new Promise(resolve => other.listen(marker, resolve));
  const before = await lstat(socketPath);
  const output = netstatHeader + `a stream 0 0 0 0 0 0 ${socketPath}\n`;
  await assert.rejects(recoverOwnerSocket(socketPath, { ownedSocketPath: marker, connect: async () => {}, runNetstat: async () => ({ stdout: output }) }), { code: 'EADDRINUSE' });
  assert.equal((await lstat(socketPath)).ino, before.ino);
 } finally {
  await new Promise(resolve => listener.close(resolve));
  await new Promise(resolve => other.close(resolve));
  await rm(directory, { recursive: true, force: true });
 }
});

test('macOS recovery detects a live listener named through a directory symlink', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-alias-'));
 const real = path.join(directory, 'real');
 const alias = path.join(directory, 'alias');
 const socketPath = path.join(real, 'owners.sock');
 const listener = net.createServer();
 try {
  await import('node:fs/promises').then(fs => fs.mkdir(real));
  await symlink(real, alias);
  await new Promise(resolve => listener.listen(path.join(alias, 'owners.sock'), resolve));
  const before = await lstat(socketPath);
  assert.equal(before.nlink, 1, 'a directory symlink is an alias even with one hard link');
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {} }), { code: 'EADDRINUSE' });
  assert.equal((await lstat(socketPath)).ino, before.ino);
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('macOS netstat retains the bound name after a socket is linked and unlinked', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-bound-name-'));
 const boundPath = path.join(directory, 'original.sock');
 const socketPath = path.join(directory, 'owners.sock');
 const listener = net.createServer();
 try {
  await new Promise(resolve => listener.listen(boundPath, resolve));
  await link(boundPath, socketPath);
  await unlink(boundPath);
  const output = execFileSync('/usr/sbin/netstat', ['-anf', 'unix'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.ok(output.split('\n').some(line => line.trimEnd().endsWith(` ${boundPath}`)));
  assert.ok(!output.split('\n').some(line => line.trimEnd().endsWith(` ${socketPath}`)));
  assert.ok((await lstat(socketPath)).isSocket());
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('macOS recovery preserves a live listener renamed after binding', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-renamed-'));
 const oldPath = path.join(directory, 'original.sock');
 const socketPath = path.join(directory, 'owners.sock');
 const listener = net.createServer();
 try {
  await new Promise(resolve => listener.listen(oldPath, resolve));
  await rename(oldPath, socketPath);
  const before = await lstat(socketPath);
  assert.equal(before.nlink, 1);
  // Model a listener whose accept queue is full: probes can refuse a live socket.
  const output = netstatHeader + `a stream 0 0 0 0 0 0 ${oldPath}\n`;
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout: output }) }));
  assert.equal((await lstat(socketPath)).ino, before.ino);
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('macOS recovery preserves a renamed listener when its old name is reused', { skip: process.platform !== 'darwin' }, async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-reused-'));
 const oldPath = path.join(directory, 'original.sock');
 const socketPath = path.join(directory, 'owners.sock');
 const listener = net.createServer();
 try {
  await new Promise(resolve => listener.listen(oldPath, resolve));
  await rename(oldPath, socketPath);
  await writeFile(oldPath, 'new object');
  const before = await lstat(socketPath);
  const output = netstatHeader + `a stream 0 0 0 0 0 0 ${oldPath}\n`;
  await assert.rejects(recoverOwnerSocket(socketPath, { connect: async () => {}, runNetstat: async () => ({ stdout: output }) }));
  assert.equal((await lstat(socketPath)).ino, before.ino);
 } finally { await new Promise(resolve => listener.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('owner lock survives garbage collection and is released on close', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-lock-gc-'));
 const modulePath = fileURLToPath(new URL('../pi-adapter/owner-server.mjs', import.meta.url));
 const script = `
  import { createOwnerServer } from ${JSON.stringify(modulePath)};
  const first = await createOwnerServer(process.argv[1]);
  for (let i = 0; i < 10; i++) { global.gc(); await new Promise(resolve => setImmediate(resolve)); }
  try { await createOwnerServer(process.argv[1]); throw Error('second start unexpectedly succeeded'); }
  catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  await first.close();
  const second = await createOwnerServer(process.argv[1]);
  await second.close();
 `;
 const child = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', script, directory], { stdio: ['ignore', 'ignore', 'pipe'] });
 let errors = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { errors += chunk; });
 try {
  const [code, signal] = await once(child, 'exit');
  assert.equal(signal, null, errors); assert.equal(code, 0, errors);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('simultaneous starts have exactly one winner', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-race-'));
 try {
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => createOwnerServer(directory)));
  const winners = results.filter(result => result.status === 'fulfilled');
  try { assert.equal(winners.length, 1); assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'EADDRINUSE').length, 2); }
  finally { await Promise.all(winners.map(result => result.value.close())); }
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('duplicate session owner is refused; disconnect makes command outcome explicit', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-webui-'));
 const server = await createOwnerServer(directory);
 const first = net.createConnection(server.socketPath); first.setEncoding('utf8');
 try {
  await once(first, 'connect'); const ready = once(first, 'data');
  const record = JSON.stringify({ type: 'register', sessionId: 'same', cwd: directory }) + '\n';
  first.write(record); await ready;
  const second = net.createConnection(server.socketPath);
  await once(second, 'connect'); const closed = once(second, 'close'); second.write(record); await closed;
  assert.equal(server.list().length, 1);
  const result = assert.rejects(server.command('same', 'prompt', { text: 'hello' }), /outcome may be unknown/);
  first.destroy(); await result;
 } finally { first.destroy(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});
