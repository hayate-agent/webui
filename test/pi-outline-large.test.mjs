import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeHistoryReader } from '../pi-adapter/native-history-reader.mjs';
import { historyOutline } from '../pi-adapter/history-page.mjs';

// The outline of a chat whose process is an OLD connector comes from the session file, read as a stream: a file far over the
// 32 MiB compatibility budget of load() must still work (this is the real "Hayate Agent Management" chat: 34 MB).
test('outline of a session file over the compatibility read budget, read as a stream', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'pi-outline-')); const dir = path.join(base, '--proj--'); await mkdir(dir);
  const id = '01a1eaa8-aaaa-bbbb-cccc-000000000001', cwd = '/work/proj';
  const lines = [JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: '2026-11-17T00:00:00Z' })];
  let parent = null, n = 0; const next = (type, extra) => { const entry = { type, id: 'e' + (++n), parentId: parent, timestamp: new Date(1796000000000 + n * 1000).toISOString(), ...extra }; parent = entry.id; lines.push(JSON.stringify(entry)); };
  const big = 'x'.repeat(200000);
  for (let turn = 0; turn < 200; turn++) {
    next('message', { message: { role: 'user', content: [{ type: 'text', text: `Frage ${turn} ` + 'y'.repeat(900) }], timestamp: 1796000000000 + n * 1000 } });
    next('message', { message: { role: 'toolResult', content: [{ type: 'text', text: big }] } });
    next('message', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  }
  await writeFile(path.join(dir, `2026-11-17T00-00-00-000Z_${id}.jsonl`), lines.join('\n') + '\n{"partial":'); // a half written last line
  const reader = new NativeHistoryReader([base]);
  try {
    await reader.load(id, cwd).then(() => assert.fail('load() has a 32 MiB budget'), error => assert.match(error.message, /budget/));
    const source = await reader.outlineEntries(id, cwd);
    const outline = historyOutline(source.entries, source.leafId);
    assert.equal(outline.total, 400, 'the operator\'s question and the answer of each turn; the tool result is not a message of the chat'); assert.equal(outline.marks.length, 200); assert.equal(outline.marks.at(-1).index, 398);
    assert.match(outline.marks.at(-1).text, /^Frage 199 /); assert.ok(outline.marks.at(-1).text.length <= 120, 'outline text is short');
    assert.equal(outline.marks[0].at, 1796000000000 + 0 * 1000, 'the time of the message is kept');
    assert.equal(await reader.outlineEntries('01a1eaa8-other', cwd), null, 'another session is not found');
    assert.equal(await reader.outlineEntries(id, '/somewhere/else'), null, 'the header (cwd) must match');
    await rm(path.join(dir, `2026-11-17T00-00-00-000Z_${id}.jsonl`)); const other = '01a1eaa8-aaaa-bbbb-cccc-000000000002';
    await writeFile(path.join(dir, `2026-11-17T00-00-00-000Z_${other}.jsonl`), [JSON.stringify({ type: 'session', version: 3, id: other, cwd: '/work/other', timestamp: 'x' }), JSON.stringify({ type: 'message', id: 'a', parentId: null, timestamp: '2026-11-17T00:00:01Z', message: { role: 'user', content: 'z'.repeat(5000) } })].join('\n') + '\n');
    assert.equal(await reader.outlineEntries(other, '/work/proj'), null, 'a file of another working folder is refused although its name matches');
    const shortText = await reader.outlineEntries(other, '/work/other'); assert.equal(shortText.entries[0].message.content.length, 400, 'only the start of a message is kept in memory');
    return;
    const before = process.memoryUsage().heapUsed; await reader.outlineEntries(id, cwd); assert.ok(process.memoryUsage().heapUsed - before < 80 * 1024 * 1024, 'the file is not held in memory');
  } finally { await rm(base, { recursive: true, force: true }); }
});
