import test from 'node:test';
import assert from 'node:assert/strict';
import { historyOutline, historyAround, fitOutline, MAX_OUTLINE, OUTLINE_BYTES } from '../pi-adapter/history-page.mjs';
import { outlineMarks, mergeOutline, loadedOutline } from '../dashboard/public/rail-marks.js';

// A tool-heavy chat: every 10th visible message is sent by the operator, the rest are replies and tool results.
const chat = (count, branchOff) => {
  const entries = []; let parent = null;
  for (let i = 0; i < count; i++) {
    const role = i % 10 === 0 ? 'user' : i % 3 ? 'toolResult' : 'assistant';
    const id = `e${i}`;
    entries.push({ id, parentId: parent, type: 'message', timestamp: new Date(1e12 + i * 1000).toISOString(), message: { role, content: role === 'user' ? [{ type: 'text', text: `  question\n number ${i}  ` }] : [{ type: 'text', text: 'x'.repeat(2000) }], timestamp: 1e12 + i * 1000 } });
    if (i % 25 === 7) entries.push({ id: `meta${i}`, parentId: id, type: 'model_change', modelId: 'm' }), parent = `meta${i}`; else parent = id;
  }
  return { entries, leaf: parent };
};

test('the outline lists EVERY sent message of the chat with its place among all messages', () => {
  const { entries, leaf } = chat(2000);
  const outline = historyOutline(entries, leaf);
  // Tool results are not messages of the chat: of the 2000 entries every 10th is the operator's, the others that are not a tool result are answers.
  const shown = entries.filter(entry => entry.message && entry.message.role !== 'toolResult').length;
  assert.equal(outline.total, shown, 'all visible messages are counted, not only a page - tool results are not among them');
  assert.ok(shown < 2000 && shown > 600);
  assert.equal(outline.marks.length, 200);
  assert.equal(outline.marks[0].index, 0); assert.equal(outline.marks.at(-1).index, entries.filter(entry => entry.message && entry.message.role !== 'toolResult' && Number(entry.id.slice(1)) < 1990).length);
  assert.equal(outline.marks[3].text, 'question number 30', 'preview: whitespace collapsed');
  assert.equal(outline.marks[3].at, 1e12 + 30 * 1000, 'creation time');
  assert.ok(JSON.stringify(outline).length < 60000, 'bounded: no bodies');
  assert.ok(!JSON.stringify(outline).includes('xxxx'), 'no reply or tool text travels');
});

test('only the active branch counts, and clipping keeps the newest marks', () => {
  const { entries, leaf } = chat(40);
  entries.push({ id: 'other', parentId: 'e5', type: 'message', message: { role: 'user', content: 'abandoned branch' }, timestamp: new Date(2e12).toISOString() });
  assert.ok(!historyOutline(entries, leaf).marks.some(mark => mark.id === 'other'));
  const big = chat(MAX_OUTLINE * 10 + 20);
  const outline = historyOutline(big.entries, big.leaf);
  assert.ok(outline.marks.length <= MAX_OUTLINE && outline.marks.length > 1000, `most of the newest marks fit (${outline.marks.length})`); assert.equal(outline.truncated, true);
  assert.equal(outline.marks.at(-1).id, `e${(MAX_OUTLINE * 10 + 20 - 1) - ((MAX_OUTLINE * 10 + 20 - 1) % 10)}`, 'the newest sent message is kept');
  assert.ok(outline.marks.every((mark, i) => i === 0 || mark.index > outline.marks[i - 1].index), 'a run of the newest marks in order');
  assert.deepEqual(historyOutline([], null), { marks: [], total: 0, truncated: false });
});

test('a window around a message holds that message, its neighbours on both sides and says what lies beyond', () => {
  const { entries, leaf } = chat(500);
  const window = historyAround(entries, leaf, 'e250');
  assert.ok(window.messages.some(message => message.id === 'e250'));
  assert.ok(window.messages.length > 20 && window.messages.length <= 64);
  assert.ok(window.messages.some(message => message.id === 'e240') && window.messages.some(message => message.id === 'e260'));
  assert.equal(window.newer, true); assert.equal(window.historyTruncated, true);
  assert.equal(window.before, window.messages[0].id, 'the cursor continues with older pages');
  assert.deepEqual(window.messages.map(message => message.id), [...window.messages.map(message => message.id)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), 'oldest first');
  assert.equal(historyAround(entries, leaf, 'e498').newer, false, 'at the end nothing is newer');
  const first = historyAround(entries, leaf, 'e0'); assert.equal(first.before, null); assert.equal(first.historyTruncated, false);
  assert.throws(() => historyAround(entries, leaf, 'nope'), /not found/);
  assert.throws(() => historyAround(entries, leaf, 'meta7'), /not found/, 'only visible messages');
});

test('a window stays inside the byte budget even for huge messages, and always holds the target', () => {
  const { entries, leaf } = chat(200);
  for (const entry of entries) if (entry.message && entry.message.role !== 'user') entry.message.content = [{ type: 'text', text: 'y'.repeat(90000) }];
  const window = historyAround(entries, leaf, 'e100');
  assert.ok(window.messages.some(message => message.id === 'e100'));
  assert.ok(Buffer.byteLength(JSON.stringify(window)) < 240000, `bounded (${Buffer.byteLength(JSON.stringify(window))})`);
});

test('rail marks cover the whole chat: position follows the place in the chat, circles never overlap', () => {
  const marks = Array.from({ length: 300 }, (_, i) => ({ id: `m${i * 10}`, index: i * 10, text: `q${i}`, at: i }));
  const placed = outlineMarks(marks, 3000, 600);
  assert.equal(placed[0].id, 'm0'); assert.ok(placed[0].top < 12);
  assert.ok(placed.at(-1).top > 580, 'the newest sent message sits at the bottom');
  assert.ok(placed.every((mark, i) => i === 0 || mark.top - placed[i - 1].top >= 12), 'never closer than one slot');
  assert.ok(placed.length > 30 && placed.length <= 50);
  const mid = placed.find(mark => mark.index === 1500); if (mid) assert.ok(Math.abs(mid.top - 300) < 12, 'half way through the chat = half way down the line');
});

test('merging: messages sent after the outline was read get a place at the end; no outline falls back to the loaded window', () => {
  const outline = { total: 100, marks: [{ id: 'a', index: 10, text: 'a', at: 1 }] };
  const merged = mergeOutline(outline, [{ id: 'a', role: 'user', text: 'a' }, { id: 'n', role: 'user', text: 'new', order: 5 }, { id: 'r', role: 'assistant', text: 'r' }]);
  assert.equal(merged.total, 101); assert.deepEqual(merged.marks.map(mark => mark.id), ['a', 'n']); assert.equal(merged.marks[1].index, 100);
  assert.deepEqual(mergeOutline(undefined, [{ id: 'u', role: 'user', text: 'x' }, { id: 'r', role: 'assistant' }]), loadedOutline([{ id: 'u', role: 'user', text: 'x' }, { id: 'r', role: 'assistant' }]));
  assert.deepEqual(loadedOutline([{ id: 'u', role: 'user', text: 'x', timestamp: 3 }, { id: 'r', role: 'assistant' }]), { total: 2, marks: [{ id: 'u', index: 0, at: 3, text: 'x' }] });
});

test('an outline never exceeds the relay limit: previews shrink first (every message keeps its circle), only then the oldest marks go', () => {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const mk = (count, text) => ({ marks: Array.from({ length: count }, (_, i) => ({ id: `0190a8b0-1234-7abc-8def-${String(i).padStart(12, '0')}`, at: 1.7e12 + i, index: i * 10, text })), total: count * 10, truncated: false });
  const wide = fitOutline(mk(1200, '日本語のとても長い質問'.repeat(12)));
  assert.ok(bytes(wide) <= OUTLINE_BYTES, `multibyte previews fit (${bytes(wide)})`);
  assert.equal(wide.marks.length, 1200, 'all circles kept: previews were shortened instead');
  assert.ok(wide.marks.every(mark => mark.text.length < 120), 'by shortening previews');
  assert.ok(OUTLINE_BYTES < 230000, 'below the 230 000 byte relay answer limit');
  const extreme = fitOutline(mk(3000, 'q'.repeat(120)));
  assert.ok(bytes(extreme) <= OUTLINE_BYTES);
  assert.equal(extreme.marks.at(-1).id.endsWith('002999'), true, 'the newest mark survives');
  assert.equal(extreme.truncated, true, 'the reader is told that older marks were cut');
  const small = mk(5, 'hello'); assert.deepEqual(fitOutline(small), small, 'a small outline is untouched');
  // End to end through the real function on a real-sized chat of long messages.
  const entries = Array.from({ length: MAX_OUTLINE + 500 }, (_, i) => ({ id: `u${i}`, parentId: i ? `u${i - 1}` : null, type: 'message', timestamp: new Date(1e12 + i).toISOString(), message: { role: 'user', content: '日本語'.repeat(80), timestamp: 1e12 + i } }));
  const real = historyOutline(entries, `u${entries.length - 1}`);
  assert.ok(bytes(real) <= OUTLINE_BYTES, `real chat outline fits (${bytes(real)})`);
});

test('crowded messages share a circle that still reaches every one of them', () => {
  const marks = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, index: i, text: `q${i}`, at: i }));   // 40 sent messages in a chat of 41
  const placed = outlineMarks(marks, 41, 300);
  assert.ok(placed.length < 40);
  assert.equal(placed.reduce((sum, mark) => sum + mark.members.length, 0), 40, 'no message is left without a circle');
  assert.deepEqual(placed.flatMap(mark => mark.members.map(member => member.id)), marks.map(mark => mark.id), 'in chat order');
  assert.ok(placed.every((mark, i) => i === 0 || mark.top - placed[i - 1].top >= 12));
});

test('merging never puts an OLDER message the outline does not list at the end', () => {
  const outline = { total: 100, marks: [{ id: 'a', index: 10, text: 'a', at: 5000 }] };
  const merged = mergeOutline(outline, [{ id: 'old', role: 'user', text: 'cut by the size limit', timestamp: 1000 }, { id: 'new', role: 'user', text: 'after', timestamp: 9000 }]);
  assert.deepEqual(merged.marks.map(mark => mark.id), ['a', 'new']);
  assert.equal(merged.total, 101);
});
