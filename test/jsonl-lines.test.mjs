import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, open } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { jsonlLines } from '../pi-adapter/jsonl-lines.mjs';
import { SessionCatalog } from '../pi-adapter/catalog.mjs';
import { NativeHistoryReader } from '../pi-adapter/native-history-reader.mjs';

const collect = async (file, options) => { const handle = await open(file, 'r'); try { const out = []; for await (const line of jsonlLines(handle, options)) out.push(line); return out; } finally { await handle.close(); } };

test('lines are split at \\n only: U+2028, U+2029 and a lone \\r inside a JSON string stay in the record', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jsonl-'));
  try {
    const file = path.join(directory, 'a.jsonl');
    const tricky = JSON.stringify({ text: 'a\u2028b\u2029c\rd' });
    assert.ok(tricky.includes('\u2028'), 'JSON.stringify keeps U+2028 raw');
    await writeFile(file, tricky + '\r\n' + '{"x":1}\n' + '{"half":');
    const lines = await collect(file, { chunkBytes: 7 });
    assert.deepEqual(lines, [tricky, '{"x":1}', '{"half":']);
    assert.deepEqual(JSON.parse(lines[0]), { text: 'a\u2028b\u2029c\rd' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('multi-byte characters split across chunk borders survive', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jsonl-'));
  try {
    const file = path.join(directory, 'b.jsonl'), line = JSON.stringify({ t: 'äöü€😀'.repeat(20) });
    await writeFile(file, line + '\n' + line + '\n');
    for (const chunkBytes of [1, 2, 3, 5, 64]) assert.deepEqual(await collect(file, { chunkBytes }), [line, line], `chunk ${chunkBytes}`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a session whose tool output contains U+2028 lists and opens in the catalog and in the native reader', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jsonl-'));
  try {
    const id = '019fef87-09a0-7453-b53b-a1e81aaaaaaa', cwd = '/work';
    const rows = [{ type: 'session', version: 3, id, cwd },
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'go' } },
      { type: 'message', id: 'r1', parentId: 'u1', message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'before\u2028after' }] } },
      { type: 'message', id: 'a1', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }];
    await writeFile(path.join(directory, `2026-08-11T06-33-52-289Z_${id}.jsonl`), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const catalog = new SessionCatalog([directory]);
    const [item] = await catalog.refresh();
    assert.deepEqual((await catalog.snapshot(item.id)).entries.map(e => e.id), ['u1', 'r1', 'a1']);
    const reader = new NativeHistoryReader([directory]);
    assert.deepEqual((await reader.outlineEntries(id, cwd)).entries.map(e => e.id), ['u1', 'r1', 'a1'], 'the outline stream sees all three entries');
    assert.equal((await reader.entry(id, cwd, 'r1')).entries[0]?.id, 'r1', 'the one-entry reader finds the record with the separator');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
