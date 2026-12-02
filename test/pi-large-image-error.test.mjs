import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeHistoryReader } from '../pi-adapter/native-history-reader.mjs';
import { imageChunk, projectMessage, historyPage } from '../pi-adapter/history-page.mjs';

// A long chat (session file over the 32 MiB compatibility budget): its pictures must still open (one entry is read as a stream),
// and a turn that failed (empty content, stopReason "error") must reach the browser WITH its error text, never as an empty row.
const id = '01a1e831-aaaa-bbbb-cccc-0000000000aa', cwd = '/work/proj', png = Buffer.alloc(3000, 7).toString('base64');
async function build() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'pi-img-')); const dir = path.join(base, '--proj--'); await mkdir(dir);
  const lines = [JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: '2026-11-17T00:00:00Z' })];
  let parent = null, n = 0; const next = (extra) => { const entry = { type: 'message', id: 'm' + (++n), parentId: parent, timestamp: new Date(1796000000000 + n * 1000).toISOString(), ...extra }; parent = entry.id; lines.push(JSON.stringify(entry)); };
  for (let turn = 0; turn < 150; turn++) next({ message: { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(250000) }] } });
  next({ message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: png }] } });
  next({ message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '503: no healthy upstream' } });
  next({ message: { role: 'assistant', content: [], stopReason: 'aborted' } });
  await writeFile(path.join(dir, `2026-11-17T00-00-00-000Z_${id}.jsonl`), lines.join('\n') + '\n{"partial":');
  return { base, dir, reader: new NativeHistoryReader([base]) };
}
test('one picture of a session file over the compatibility budget is read as a stream', async () => {
  const { base, dir, reader } = await build();
  try {
    await reader.load(id, cwd).then(() => assert.fail('load() has a 32 MiB budget'), error => assert.match(error.message, /budget/));
    const source = await reader.entry(id, cwd, 'm151');
    const chunk = imageChunk(source.entries, 'm151', 0, 0);
    assert.equal(chunk.size, 3000); assert.equal(chunk.mimeType, 'image/png'); assert.equal(chunk.done, true);
    assert.equal(source.entries.length, 1, 'only the wanted entry is kept');
    assert.deepEqual((await reader.entry(id, cwd, 'nope')).entries, [], 'an unknown entry is an empty answer');
    assert.deepEqual((await reader.entry(id, cwd, 'm15.')).entries, [], 'the id is matched exactly, not as a pattern');
    assert.equal((await reader.entry(id, cwd, 'm1')).entries[0].id, 'm1', 'm1 is not confused with m10, m11…');
    assert.equal(await reader.entry(id, '/somewhere/else', 'm151'), null, 'the header (cwd) must match');
    assert.equal(await reader.entry('01a1e831-other', cwd, 'm151'), null, 'another session is not found');
    assert.equal(await reader.entry(id, cwd, ''), null);
    assert.equal(await reader.entry(id, cwd, 'm151', { maxBytes: 1000 }).then(() => 'read', () => 'refused'), 'refused', 'the byte limit still applies');
  } finally { await rm(base, { recursive: true, force: true }); }
});
test('a failed turn carries its error text', () => {
  const failed = projectMessage({ id: 'a', type: 'message', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '503: no healthy upstream' } });
  assert.equal(failed.error, '503: no healthy upstream'); assert.equal(failed.stopReason, 'error');
  const aborted = projectMessage({ id: 'b', type: 'message', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'aborted' } });
  assert.equal(aborted.error, 'Aborted');
  const fine = projectMessage({ id: 'c', type: 'message', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason: 'stop' } });
  assert.equal(fine.error, undefined);
  const long = projectMessage({ id: 'd', type: 'message', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'e'.repeat(5000) } });
  assert.equal(long.error.length, 2000);
});
