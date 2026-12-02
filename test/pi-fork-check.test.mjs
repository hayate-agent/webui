import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';

// "Can this session be forked?" is asked for every session in the list. It used to fetch the COMPLETE branch of the
// session (megabytes for a long chat); the native PI timed out, dropped the connection, the session vanished from the list and
// every request in between failed ("adapter-refused" in the log, 667 times). A small page holds the same two facts.
async function owner(pi, directory, sessionId, features, busy = false) {
 const peer = net.createConnection(pi.owners.socketPath); peer.setEncoding('utf8'); await once(peer, 'connect');
 const registered = once(peer, 'data'); peer.write(JSON.stringify({ type: 'register', sessionId, cwd: directory, name: 'T', features }) + '\n'); await registered;
 const commands = []; peer.on('data', chunk => { for (const line of chunk.split('\n').filter(Boolean)) { const command = JSON.parse(line); commands.push(command.command); peer.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: { messages: [], busy, sessionFile: path.join(directory, 's.jsonl'), entries: [] } }) + '\n'); } });
 return { peer, commands };
}

test('the fork check asks a native owner for one small page, never for the complete branch', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-fork-check-'));
 const pi = await createPiService({ directory, roots: [directory] });
 const origin = `http://127.0.0.1:${pi.server.address().port}`;
 const modern = await owner(pi, directory, 'modern', ['history-page-v1']);
 const legacy = await owner(pi, directory, 'legacy', []);
 try {
  const reply = await (await fetch(`${origin}/api/pi/sessions/modern/fork`)).json();
  assert.equal(reply.eligible, true);
  assert.deepEqual(modern.commands, ['snapshot-page'], 'a page, not the whole branch');
  const old = await (await fetch(`${origin}/api/pi/sessions/legacy/fork`)).json();
  assert.equal(old.eligible, true);
  assert.deepEqual(legacy.commands, ['snapshot'], 'a connector without pages keeps the complete read');
 } finally { modern.peer.destroy(); legacy.peer.destroy(); await pi.stop(); }
});

test('a failing request names method and kind in the log, never an id, path or text', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-fork-log-'));
 const pi = await createPiService({ directory, roots: [directory] });
 const origin = `http://127.0.0.1:${pi.server.address().port}`;
 const peer = net.createConnection(pi.owners.socketPath); peer.setEncoding('utf8'); await once(peer, 'connect');
 const registered = once(peer, 'data'); peer.write(JSON.stringify({ type: 'register', sessionId: 'secret-session-id', cwd: directory, name: 'T', features: ['history-page-v1'] }) + '\n'); await registered;
 peer.on('data', chunk => { for (const line of chunk.split('\n').filter(Boolean)) peer.write(JSON.stringify({ type: 'response', id: JSON.parse(line).id, success: false }) + '\n'); });
 const lines = []; const original = console.error; console.error = (...parts) => { lines.push(parts.join(' ')); };
 try {
  const reply = await fetch(`${origin}/api/pi/sessions/secret-session-id/fork`);
  assert.equal(reply.status, 409);
 } finally { console.error = original; peer.destroy(); await pi.stop(); }
 const line = lines.find(text => text.startsWith('PI request failed:'));
 assert.equal(line, 'PI request failed: GET fork - PI owner rejected command');
});

test('a fork from a message is possible while the session works; a fork of the whole session still waits', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-fork-busy-'));
 const pi = await createPiService({ directory, roots: [directory] });
 const origin = `http://127.0.0.1:${pi.server.address().port}`;
 const busy = await owner(pi, directory, 'busy', ['history-page-v1'], true);
 try {
  const whole = await (await fetch(`${origin}/api/pi/sessions/busy/fork`)).json();
  assert.equal(whole.eligible, false); assert.match(whole.reason, /idle/);
  const message = await (await fetch(`${origin}/api/pi/sessions/busy/fork?message=1`)).json();
  assert.equal(message.eligible, true, 'the part before a chosen message is complete even while a turn runs');
  const post = body => fetch(`${origin}/api/pi/sessions/busy/fork`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-hayate-webui': '1' }, body: JSON.stringify(body) });
  const refused = await post({}); assert.match((await refused.json()).error, /idle/, 'the whole-session refusal names the reason');
  const started = await post({ entryId: 'abc' }); const text = JSON.stringify(await started.json().catch(() => ({})));
  assert.doesNotMatch(text, /idle/, 'a message fork is not refused for being busy (it only fails later because the fixture cannot start PI)');
 } finally { busy.peer.destroy(); await pi.stop(); }
});

test('every session in the list says when it was last active - also a live session whose file is too large to read', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-activity-'));
 const sessions = path.join(directory, 'sessions'); await mkdir(sessions);
 const when = new Date(Date.now() - 3600 * 1000);
 const big = path.join(sessions, `2026-12-01T10-00-00-000Z_big-live.jsonl`);
 await writeFile(big, JSON.stringify({ type: 'session', version: 3, id: 'big-live', cwd: directory }) + '\n' + 'x'.repeat(9 * 1024 * 1024) + '\n'); await utimes(big, when, when);
 const pi = await createPiService({ directory, roots: [directory], sessionRoots: [sessions] });
 const origin = `http://127.0.0.1:${pi.server.address().port}`;
 const live = await owner(pi, directory, 'big-live', ['history-page-v1']);
 try {
  const list = (await (await fetch(`${origin}/api/pi/sessions`, { headers: { origin } })).json()).sessions;
  const item = list.find(session => session.id === 'big-live');
  assert.ok(item, 'the live session is listed');
  assert.equal(Math.round(item.updatedAt / 1000), Math.round(when.getTime() / 1000), 'its time is the last write of its file, although the file is over the read limit');
 } finally { live.peer.destroy(); await pi.stop(); }
});
