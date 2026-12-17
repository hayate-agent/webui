import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPiService } from '../pi-adapter/service.mjs';
import { attachDocument, documentChunk, withDocuments } from '../pi-adapter/chat-documents.mjs';

test('only explicitly attached copies are readable, in the intended session and message', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'pi-doc-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = path.join(root, 'sessions'), folder = path.join(sessions, '--example--');
  await mkdir(folder, { recursive: true });
  const session = '019f0000-bbbb-7ccc-8ddd-0000000000b2', pdf = 'file:///exports/guide.pdf', md = '.plans/draft.md';
  const text = '[Guide](' + pdf + ') and [Plan](' + md + ') and [Secret](file:///private/memo.md)';
  const rows = [
    { type: 'session', version: 3, id: session, cwd: root, timestamp: '2026-11-16T00:00:00Z' },
    { type: 'message', id: 'm1', parentId: null, message: { role: 'assistant', content: text } },
    { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: text } },
  ];
  await writeFile(path.join(folder, '2026-11-16T00-00-00-000Z_' + session + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const service = await createPiService({ directory: root, roots: [root], sessionRoots: [sessions] });
  t.after(() => service.stop());
  const origin = 'http://127.0.0.1:' + service.server.address().port;
  const get = suffix => fetch(origin + '/api/pi/sessions' + suffix, { headers: { origin } });
  const id = (await (await get('')).json()).sessions.find(item => item.nativeId === session).id;
  const page = async suffix => (await (await get('/' + id + suffix)).json()).messages;
  assert.equal((await page('?view=remote'))[0].documents, undefined);
  const bytes = Buffer.from('%PDF-1.4\n' + 'x'.repeat(216388));
  const pdfId = await attachDocument(root, session, 'm1', pdf, bytes);
  const mdId = await attachDocument(root, session, 'm1', md, Buffer.from('# Edited plan'));
  for (const suffix of ['', '?view=remote', '/around?message=m1']) {
    const [answer, other] = await page(suffix);
    assert.deepEqual(answer.documents, [{ path: pdf, snapshotId: pdfId }, { path: md, snapshotId: mdId }]);
    assert.equal(other.documents, undefined);
  }
  assert.equal((await withDocuments(root, session, [{ id: 'm1', text, role: 'user' }]))[0].documents, undefined);
  const read = (file, offset, chat = id) => get('/' + chat + '/document?id=' + encodeURIComponent(file) + '&offset=' + offset);
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 60000) {
    const res = await read(pdfId, offset);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const part = await res.json();
    assert.equal(part.size, bytes.length); assert.equal(part.offset, offset);
    assert.ok(part.data.length <= 80000); parts.push(Buffer.from(part.data, 'base64'));
  }
  assert.deepEqual(Buffer.concat(parts), bytes);
  assert.equal(Buffer.from((await (await read(mdId, 0)).json()).data, 'base64').toString(), '# Edited plan');
  for (const args of [[pdfId, -1], [pdfId, bytes.length], [pdfId, 0, 'another'], ['../private/memo.md', 0]]) {
    assert.equal((await read(...args)).status, 404);
  }
  await assert.rejects(documentChunk(root, 'other', pdfId, 0));
  await assert.rejects(attachDocument(root, session, 'm1', pdf, Buffer.from('not PDF')));
  await assert.rejects(attachDocument(root, session, 'm1', md, Buffer.alloc(5242881)));
  const copy = path.join(root, 'chat-documents', session, mdId);
  await rm(copy); await symlink(import.meta.filename, copy);
  assert.equal((await read(mdId, 0)).status, 404);
});
