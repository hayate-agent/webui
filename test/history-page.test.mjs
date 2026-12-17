import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyPage, historyAround, projectMessage, quiet, textChunk } from '../pi-adapter/history-page.mjs';
test('the chat holds only what a person reads: tool calls are not part of an answer, an answer that only called tools is not shown', () => {
 const call = { type: 'toolCall', id: 't', name: 'bash', arguments: { command: 'ls -la' } };
 const entries = [
  { id: 'u', type: 'message', parentId: null, message: { role: 'user', content: 'list it' } },
  { id: 'a1', type: 'message', parentId: 'u', message: { role: 'assistant', content: [call] } },
  { id: 'r1', type: 'message', parentId: 'a1', message: { role: 'toolResult', toolCallId: 't', toolName: 'bash', content: [{ type: 'text', text: 'big output' }] } },
  { id: 'a2', type: 'message', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, call] } },
  { id: 'a3', type: 'message', parentId: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'Done: 3 files' }, call] } },
  { id: 'a4', type: 'message', parentId: 'a3', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'boom' } },
  { id: 'a5', type: 'message', parentId: 'a4', message: { role: 'assistant', content: [{ type: 'text', text: '   ' }] } },
  { id: 'a6', type: 'message', parentId: 'a5', message: { role: 'assistant', content: [{ type: 'image', mimeType: 'image/png', data: 'QUJD' }, call] } },
 ];
 const page = historyPage(entries, 'a6');
 assert.deepEqual(page.messages.map(message => message.id), ['u', 'a2', 'a3', 'a4', 'a6'], 'tool-only answers, tool results and blank answers are gone; reasoning, text, errors and an answer that is only an image stay');
 assert.ok(page.messages.every(message => !('toolCalls' in message)), 'no tool call travels with an answer');
 assert.ok(!JSON.stringify(page).includes('big output') && !JSON.stringify(page).includes('ls -la'), 'neither the output nor the command');
 assert.equal(quiet([{ id: 'x', role: 'toolResult', text: 'o' }, { id: 'y', role: 'assistant', text: '', toolCalls: [{}] }, { id: 'z', role: 'assistant', text: 'hi', toolCalls: [{}] }, { id: 'w', role: 'user', text: 'q' }]).map(message => [message.id, 'toolCalls' in message]).join(), 'z,false,w,false', 'an older connector\'s page is cleaned the same way');
 assert.deepEqual(quiet(undefined), []);
});
test('native history pages stay bounded and cover10Kmessages without overlap', () => {
 const entries = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), parentId: i ? String(i - 1) : null, type: 'message', message: { role: 'user', content: `Message${i}` } }));
 const ids = new Set(); let before, pages = 0;
 do {
  const page = historyPage(entries, '9999', before);
  assert.ok(page.messages.length <= 64); assert.ok(Buffer.byteLength(JSON.stringify(page)) < 125000);
  for (const message of page.messages) { assert.ok(!ids.has(message.id)); ids.add(message.id); }
  before = page.before; pages++;
 } while (before);
 assert.equal(ids.size, 10000); assert.ok(pages > 100);
 assert.throws(() => historyPage(entries, '9999', 'missing'), /cursor changed/);
});
test('Pi links long write IDs across follow-up answers only for quoted documents on this branch', () => {
 const path = '.plans/vanillalearn-import-und-agenten.md', callId = 'x'.repeat(91);
 const messages = [
  { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'write_plan_doc', arguments: { path } }] },
  { role: 'toolResult', toolCallId: callId, isError: false },
  { role: 'assistant', content: 'Done' },
  { role: 'user', content: 'Where?' },
  { role: 'assistant', content: 'See `vanillalearn/' + path + '`' },
  { role: 'assistant', content: 'Other: `.plans/private.md`' },
  { role: 'assistant', content: '`/project/vanillalearn/' + path + '`' },
  { role: 'assistant', content: '[Editorial plan](' + path + ')' }
 ];
 const entries = messages.map((message, id) => ({ id: String(id), parentId: String(id - 1), type: 'message', message }));
 const page = historyPage(entries, '7').messages;
 for (const id of ['2', '4', '6', '7']) assert.deepEqual(page.find(m => m.id === id).documents, [{ path, callId }]);
 assert.equal(page.find(m => m.id === '5').documents, undefined);
 entries[4].parentId = '-1';
 assert.equal(historyPage(entries, '6').messages.at(-1).documents, undefined);
});
test('long answers, successful Markdown writes and Unicode continuation survive paging and jumps', () => {
 const text = 'Start' + '語🙂\n'.repeat(31000) + 'End';
 const messages = [
  { role: 'assistant', content: ['ok', 'failed'].map(id => ({ type: 'toolCall', id, name: 'write_plan_doc', arguments: { path: id + '.md', content: 'private draft' } })) },
  { role: 'toolResult', toolCallId: 'ok', isError: false }, { role: 'toolResult', toolCallId: 'failed', isError: true },
  { role: 'assistant', content: text }
 ];
 const entries = messages.map((message, id) => ({ id: String(id), parentId: String(id - 1), type: 'message', message }));
 const [answer] = historyPage(entries, '3').messages;
 assert.deepEqual(answer.documents, [{ callId: 'ok', path: 'ok.md' }]);
 assert.deepEqual(historyAround(entries, '3', '3').messages[0], answer);
 assert.equal(answer.textLength, text.length);
 let result = answer.text;
 assert.ok(result.startsWith('Start'));
 while (result.length < text.length) {
  const part = textChunk(entries, '3', result.length);
  assert.ok(part.chunk && Buffer.byteLength(JSON.stringify(part)) < 101000);
  result += part.chunk;
 }
 assert.equal(result, text);
 assert.throws(() => textChunk(entries, '1', 0), /not found/);
 assert.throws(() => textChunk(entries, '3', -1), /offset/);
});

test('large message and tool arguments are capped before owner socket serialization', () => {
 const entries = [{ id: 'one', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1000000) }, { type: 'toolCall', id: 'tool', name: 'read', arguments: { output: 'y'.repeat(1000000) } }] } }];
 const page = historyPage(entries, 'one');
 assert.ok(page.messages[0].text.length > 99000);
 assert.equal(page.messages[0].truncated, true);
 assert.ok(Buffer.byteLength(JSON.stringify(page.messages[0])) <= 100000);
});

test('pages carry timestamps and image metadata without image bytes', () => {
 const entries = [
  { id: 'u', type: 'message', parentId: null, timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', mimeType: 'image/png', data: 'A'.repeat(4000) }] } },
  { id: 'r', type: 'message', parentId: 'u', timestamp: '2026-11-20T10:00:05.000Z', message: { role: 'toolResult', toolCallId: 't', toolName: 'bash', isError: false, durationMs: 4200, content: [{ type: 'text', text: 'ok' }] } }
 ];
 const page = historyPage(entries, 'r');
 assert.equal(page.messages.length, 1, 'the tool result is not a chat message');
 assert.equal(page.messages[0].timestamp, '2026-11-20T10:00:00.000Z');
 assert.deepEqual(page.messages[0].images, [{ mimeType: 'image/png', bytes: 3000 }]);
 assert.ok(!JSON.stringify(page).includes('AAAA'));
});
