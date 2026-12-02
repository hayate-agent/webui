import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, stat, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPiService, validFolderName } from '../pi-adapter/service.mjs';
import { startRelayClient } from '../pi-adapter/relay-client.mjs';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';

// New folder for the dashboard's folder picker, end to end on a real disk: dashboard request -> relay client -> PI service.
test('a PI host creates a folder through the neutral request; refusals come back as answers; nothing leaves the roots', async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-mkdir-')));
  const root = path.join(base, 'root'), outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'alpha'), { recursive: true }); await mkdir(outside); await symlink(outside, path.join(root, 'escape'));
  const priv = await mkdtemp(path.join(os.tmpdir(), 'pi-mkdir-bridge-'));
  const service = await createPiService({ directory: priv, roots: [root], makeRpc: () => { throw Error('no worker'); } });
  const adapterOrigin = `http://127.0.0.1:${service.server.address().port}`;
  let ws;
  class FakeWS extends EventEmitter { readyState = 1; bufferedAmount = 0; constructor() { super(); ws = this; } send(text) { this.emit('response', JSON.parse(text)); } close() { this.readyState = 3; } terminate() { this.readyState = 3; this.emit('close', 1000); } }
  const stateFile = path.join(priv, 'state.json');
  await writeFile(stateFile, JSON.stringify({ endpoint: 'https://relay.example', id: randomUUID(), token: randomBytes(32).toString('base64url'), capabilities: ['projects', 'streams', 'messages', 'activity'], expiresAt: Date.now() + 60000 }));
  const client = await startRelayClient({ endpoint: 'https://relay.example', stateFile, adapterOrigin, WebSocketClass: FakeWS, mcpTools: createMcpTools({ configFile: '/nonexistent/mcp.json', env: {} }) });
  const ask = async (capability, input) => {
    const id = randomUUID();
    // The relay can push feature/event frames while a request is in flight.
    // Match the request identity instead of treating the next frame as its answer.
    const answer = new Promise(resolve => {
      const receive = frame => { if (frame.type === 'response' && frame.id === id) { ws.off('response', receive); resolve(frame); } };
      ws.on('response', receive);
    });
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'request', id, capability, input })), false);
    return answer;
  };
  try {
    // The dashboard reads the features of a PI host from the STREAMS list; all three answers must announce the same.
    for (const [capability, action] of [['projects', 'list'], ['projects', 'resolve'], ['activity', 'list'], ['streams', 'list']]) { const answer = await ask(capability, { action }); assert.equal(answer.ok, true, capability + '/' + action + ' answered'); assert.ok(answer.result.features.includes('directory-create-v1'), capability + '/' + action); }
    const ok = await ask('streams', { action: 'make-directory', path: root, name: 'Neuer Ordner' });
    assert.equal(ok.ok, true); assert.equal(ok.result.directory, path.join(root, 'Neuer Ordner'));
    assert.ok((await stat(ok.result.directory)).isDirectory());
    const listed = (await ask('streams', { action: 'directories', path: root })).result;
    assert.ok(listed.entries.some(entry => entry.name === 'Neuer Ordner'), 'the new folder shows up in the picker listing');
    // The new folder has a space in its name and can be opened (and a folder can be made inside it).
    const opened = await ask('streams', { action: 'directories', path: ok.result.directory });
    assert.equal(opened.ok, true, 'a folder with a space opens'); assert.equal(opened.result.directory, ok.result.directory); assert.deepEqual(opened.result.entries, []);
    assert.equal((await ask('streams', { action: 'make-directory', path: ok.result.directory, name: 'Unter Ordner' })).result.directory, path.join(root, 'Neuer Ordner', 'Unter Ordner'));
    assert.deepEqual((await ask('streams', { action: 'make-directory', path: root, name: 'alpha' })).result, { error: 'exists' });
    for (const bad of ['../x', 'a/b', '.hidden', '', ' x', 'a\u0000b']) { const answer = await ask('streams', { action: 'make-directory', path: root, name: bad }); assert.deepEqual(answer.result, { error: 'invalid-name' }, JSON.stringify(bad)); }
    assert.equal((await ask('streams', { action: 'make-directory', path: root, name: 'x'.repeat(129) })).ok, false, 'an overlong name is refused outright');
    assert.deepEqual((await ask('streams', { action: 'make-directory', path: outside, name: 'evil' })).result, { error: 'not-allowed' });
    assert.deepEqual((await ask('streams', { action: 'make-directory', path: path.join(root, 'escape'), name: 'evil' })).result, { error: 'not-allowed' }, 'a link out of the root is no way out');
    assert.deepEqual((await ask('streams', { action: 'make-directory', path: path.join(root, 'missing'), name: 'x' })).result, { error: 'not-allowed' });
    await assert.rejects(stat(path.join(outside, 'evil')), { code: 'ENOENT' });
    assert.equal((await ask('streams', { action: 'make-directory', path: 5, name: 'x' })).ok, false, 'malformed requests are refused');
    // A web page cannot create folders on the host through the loopback service.
    const hostile = await fetch(adapterOrigin + '/api/pi/dirs', { method: 'POST', headers: { origin: 'http://evil.test', 'content-type': 'application/json' }, body: JSON.stringify({ path: root, name: 'pwned' }) });
    assert.equal(hostile.status, 403); await assert.rejects(stat(path.join(root, 'pwned')), { code: 'ENOENT' });
  } finally { await client.stop?.(); await service.stop(); await rm(base, { recursive: true, force: true }); await rm(priv, { recursive: true, force: true }); }
});

test('folder names: one plain segment', () => {
  for (const good of ['a', 'Mein Projekt', 'x'.repeat(128), 'ü-ö_1.2']) assert.equal(validFolderName(good), true, good);
  for (const bad of ['', '.', '..', '.git', 'a/b', 'a\\b', ' a', 'a ', 'x'.repeat(129), 'a\nb', 5, null]) assert.equal(validFolderName(bad), false, String(bad));
});
