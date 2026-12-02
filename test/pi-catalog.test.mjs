import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SessionCatalog } from '../pi-adapter/catalog.mjs';
test('native catalog is read only, opaque, incremental and ignores symlink escape', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-'));
 const outside = await mkdtemp(path.join(os.tmpdir(), 'pi-outside-'));
 try {
  await mkdir(path.join(directory, 'project'));
  const records = [
   { type: 'session', version: 3, id: 'native', cwd: '/work/project' },
   { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'hello' } },
   { type: 'session_info', id: 'b', parentId: 'a', name: 'Saved project' },
  ];
  const file = path.join(directory, 'project', 'saved.jsonl');
  await writeFile(file, records.map(record => JSON.stringify(record)).join('\n') + '\n{"partial":');
  await writeFile(path.join(outside, 'private.jsonl'), JSON.stringify(records[0]) + '\n');
  await symlink(outside, path.join(directory, 'escape'));
  const catalog = new SessionCatalog([directory]);
  const items = await catalog.refresh(); assert.equal(items.length, 1);
  assert.equal(items[0].name, 'Saved project'); assert.equal(items[0].readOnly, true);
  assert.match(items[0].id, /^disk_[a-f0-9]+$/); assert.equal(items[0].path, undefined);
  const snapshot = await catalog.snapshot(items[0].id); assert.equal(snapshot.leafId, 'b');
  await assert.rejects(() => catalog.snapshot('/etc/passwd'), /not in allowed/);
  assert.equal((await catalog.refresh())[0].id, items[0].id);
 } finally { await rm(directory, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('no session is dropped, however many large ones exist; the list is newest first', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-new-'));
 try {
  // 6 MiB per file, 16 MiB budget: only two fit. The names sort the OLD ones first (directory order); the newest is last.
  const pad = 'x'.repeat(6 * 1024 * 1024 - 400);
  const write = async (name, id, ageSeconds) => {
   const file = path.join(directory, name);
   await writeFile(file, [{ type: 'session', version: 3, id, cwd: '/work' }, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: pad } }].map(r => JSON.stringify(r)).join('\n') + '\n');
   const when = new Date(Date.now() - ageSeconds * 1000); await utimes(file, when, when);
  };
  await write('a-old.jsonl', 'old-1', 3000); await write('b-old.jsonl', 'old-2', 2000); await write('c-old.jsonl', 'old-3', 1000); await write('z-newest.jsonl', 'newest', 1);
  const items = await new SessionCatalog([directory]).refresh();
  assert.deepEqual(items.map(item => item.nativeId), ['newest', 'old-3', 'old-2', 'old-1'], 'every session is listed, newest first');
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a session is listed however large its file is, and a normal one can be opened', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-big-'));
 try {
  const pad = 'y'.repeat(1024 * 1024);
  const lines = [{ type: 'session', version: 3, id: 'huge', cwd: '/work' }, { type: 'session_info', id: 'n', parentId: null, name: 'Long running chat' }];
  for (let i = 0; i < 12; i++) lines.push({ type: 'message', id: 'm' + i, parentId: i ? 'm' + (i - 1) : 'n', message: { role: 'user', content: pad } });
  const file = path.join(directory, 'huge.jsonl');
  await writeFile(file, lines.map(r => JSON.stringify(r)).join('\n') + '\n');
  // Many other big files together exceed any read budget.
  for (let i = 0; i < 5; i++) await writeFile(path.join(directory, `other${i}.jsonl`), [{ type: 'session', version: 3, id: 'o' + i, cwd: '/work' }, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: pad.repeat(9) } }].map(r => JSON.stringify(r)).join('\n') + '\n');
  const catalog = new SessionCatalog([directory]);
  const items = await catalog.refresh();
  assert.equal(items.length, 6, 'every session is listed, whatever its size');
  const huge = items.find(item => item.nativeId === 'huge'); assert.equal(huge.name, 'Long running chat');
  assert.equal((await catalog.snapshot(huge.id)).entries.length, 13, 'opening reads the entries');
  // Growing session: the new name is picked up without re-reading everything.
  await writeFile(file, JSON.stringify({ type: 'session_info', id: 'n2', parentId: 'm11', name: 'Renamed' }) + '\n', { flag: 'a' });
  assert.equal((await catalog.refresh()).find(item => item.nativeId === 'huge').name, 'Renamed');
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a file without a valid session header is not listed', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-bad-'));
 try {
  await writeFile(path.join(directory, 'a.jsonl'), '{"type":"message"}\n'); await writeFile(path.join(directory, 'b.jsonl'), 'not json\n');
  assert.deepEqual(await new SessionCatalog([directory]).refresh(), []);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a listed session replaced by a symlink to a file outside the roots cannot be opened', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-swap-')), outside = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-secret-'));
 try {
  const header = JSON.stringify({ type: 'session', version: 3, id: 'swap', cwd: '/work' });
  const file = path.join(directory, 'swap.jsonl');
  await writeFile(file, header + '\n' + JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'mine' } }) + '\n');
  const catalog = new SessionCatalog([directory]);
  const [item] = await catalog.refresh();
  await writeFile(path.join(outside, 'secret.jsonl'), header + '\n' + JSON.stringify({ type: 'message', id: 'x', parentId: null, message: { role: 'user', content: 'SECRET' } }) + '\n');
  await rm(file); await symlink(path.join(outside, 'secret.jsonl'), file);
  await assert.rejects(() => catalog.snapshot(item.id), /not in allowed/);
 } finally { await rm(directory, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('names are found incrementally: CRLF files, a line completed later, and an inline image line that is never held', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-inc-'));
 try {
  const file = path.join(directory, 'inc.jsonl');
  const line = r => JSON.stringify(r);
  const image = line({ type: 'message', id: 'img', parentId: null, message: { role: 'user', content: 'z'.repeat(6 * 1024 * 1024) } });
  await writeFile(file, [line({ type: 'session', version: 3, id: 'inc', cwd: '/work' }), image, line({ type: 'session_info', id: 'n1', parentId: 'img', name: 'First' })].join('\r\n') + '\r\n');
  const catalog = new SessionCatalog([directory]);
  assert.equal((await catalog.refresh())[0].name, 'First', 'CRLF lines and a 6 MiB line before the name');
  // The next record is written in two parts: the half line must not be consumed, the finished line must be seen.
  const second = line({ type: 'session_info', id: 'n2', parentId: 'n1', name: 'Second' });
  await writeFile(file, second.slice(0, 20), { flag: 'a' });
  assert.equal((await catalog.refresh())[0].name, 'First', 'a half written line changes nothing');
  await writeFile(file, second.slice(20) + '\n', { flag: 'a' });
  assert.equal((await catalog.refresh())[0].name, 'Second', 'the completed line is read on the next scan');
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a header line that is absurdly long is not a session', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-hdr-'));
 try {
  await writeFile(path.join(directory, 'x.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'x', cwd: '/w', pad: 'p'.repeat(5 * 1024 * 1024) }) + '\n');
  assert.deepEqual(await new SessionCatalog([directory]).refresh(), []);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the scan position is exact and small chunks and long lines are handled', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-pos-'));
 try {
  const file = path.join(directory, 'pos.jsonl'), line = r => JSON.stringify(r);
  const head = line({ type: 'session', version: 3, id: 'pos', cwd: '/w' }) + '\n';
  const named = line({ type: 'session_info', id: 'a', parentId: null, name: 'Short' }) + '\n';
  const hidden = line({ type: 'session_info', id: 'b', parentId: 'a', name: 'Hidden', pad: 'h'.repeat(3000) }) + '\n';
  await writeFile(file, head + named + hidden);
  // 64-byte chunks, 1 KiB line limit: lines span many chunks; the 3 KB record is skipped, never parsed or held.
  const catalog = new SessionCatalog([directory], { chunk: 64, maxLine: 1024 });
  const [item] = await catalog.refresh();
  assert.equal(item.name, 'Short', 'a line beyond the limit is skipped');
  const size = Buffer.byteLength(head + named + hidden);
  assert.equal(catalog.cache.get(item.id).scanned, size, 'the scan position is the exact end of the last complete line');
  // A half written line does not move the position.
  const next = line({ type: 'session_info', id: 'c', parentId: 'b', name: 'Third' });
  await writeFile(file, next.slice(0, 15), { flag: 'a' });
  await catalog.refresh();
  assert.equal(catalog.cache.get(item.id).scanned, size, 'an incomplete line is not consumed');
  await writeFile(file, next.slice(15) + '\n', { flag: 'a' });
  const [after] = await catalog.refresh();
  assert.equal(after.name, 'Third'); assert.equal(catalog.cache.get(item.id).scanned, size + Buffer.byteLength(next) + 1);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a header longer than the line limit is not a session', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-hdr2-'));
 try {
  await writeFile(path.join(directory, 'x.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'x', cwd: '/w', pad: 'p'.repeat(3000) }) + '\n');
  assert.deepEqual(await new SessionCatalog([directory], { chunk: 64, maxLine: 1024 }).refresh(), []);
  assert.equal((await new SessionCatalog([directory]).refresh()).length, 1, 'with the real limit it is a normal session');
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a header that crosses the line limit exactly at its newline is not a session', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-hdr3-'));
 try {
  // 100 bytes: the first 64-byte chunk holds 64 (under the 90 limit), the newline arrives in the second chunk.
  const base = JSON.stringify({ type: 'session', version: 3, id: 'x', cwd: '/w', pad: '' });
  const header = JSON.stringify({ type: 'session', version: 3, id: 'x', cwd: '/w', pad: 'p'.repeat(100 - Buffer.byteLength(base)) });
  assert.equal(Buffer.byteLength(header), 100);
  await writeFile(path.join(directory, 'x.jsonl'), header + '\n');
  assert.deepEqual(await new SessionCatalog([directory], { chunk: 64, maxLine: 90 }).refresh(), []);
  assert.equal((await new SessionCatalog([directory], { chunk: 64, maxLine: 100 }).refresh()).length, 1, 'exactly at the limit is fine');
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a session file that is rewritten (not appended) is read again from the start', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-rew-'));
 try {
  const file = path.join(directory, 'rew.jsonl'), line = r => JSON.stringify(r);
  await writeFile(file, [line({ type: 'session', version: 3, id: 'old', cwd: '/w' }), line({ type: 'session_info', id: 'a', parentId: null, name: 'Old name' })].join('\n') + '\n');
  const catalog = new SessionCatalog([directory]);
  assert.equal((await catalog.refresh())[0].name, 'Old name');
  // Same path, bigger, different session (e.g. a fork written over it).
  await writeFile(file, [line({ type: 'session', version: 3, id: 'new', cwd: '/w2' }), line({ type: 'session_info', id: 'b', parentId: null, name: 'New name' }), line({ type: 'message', id: 'm', parentId: 'b', message: { role: 'user', content: 'x'.repeat(200) } })].join('\n') + '\n');
  const [item] = await catalog.refresh();
  assert.deepEqual([item.nativeId, item.name, item.cwd], ['new', 'New name', '/w2']);
 } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a session beyond the open limit is listed but refuses to open with a clear reason; below it opens', async () => {
 const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-catalog-lim-'));
 try {
  const rows = [{ type: 'session', version: 3, id: 'lim', cwd: '/w' }, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'x'.repeat(5000) } }];
  await writeFile(path.join(directory, 'lim.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const [item] = await new SessionCatalog([directory], { maxOpen: 4000 }).refresh().then(async () => new SessionCatalog([directory], { maxOpen: 4000 }).refresh());
  assert.equal(item.nativeId, 'lim', 'listed');
  const small = new SessionCatalog([directory], { maxOpen: 4000 }); await small.refresh();
  await assert.rejects(() => small.snapshot(item.id), /too large to open/);
  const roomy = new SessionCatalog([directory], { maxOpen: 100000 }); await roomy.refresh();
  assert.equal((await roomy.snapshot(item.id)).entries.length, 1);
 } finally { await rm(directory, { recursive: true, force: true }); }
});
