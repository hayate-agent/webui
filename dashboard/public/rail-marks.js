// Pure placement of the timeline rail circles (no DOM, so node tests can import it).
export const SLOT = 12;
/** Circles for the sent messages of the WHOLE chat. `marks` come from the agent's outline ({id, at, index, text}); `total` is the
 * number of messages in the chat, so a circle sits where its message sits in the chat, loaded or not. */
export function outlineMarks(marks, total, height, slot = SLOT) {
  const last = Math.max(1, total - 1), out = [];
  for (const mark of marks) {
    const top = Math.round((total <= 1 ? 0.5 : Math.min(1, mark.index / last)) * Math.max(0, height - slot)) + slot / 2;
    const message = { id: mark.id, role: 'user', text: mark.text, at: mark.at };
    // A circle needs its own `slot` px. Messages that would cover each other SHARE the circle of the first one: it knows all of
    // them (`members`), so none is unreachable: the tooltip says how many, and each click goes to the next one.
    if (out.length && top - out.at(-1).top < slot) { out.at(-1).members.push({ id: mark.id, index: mark.index, message }); continue; }
    out.push({ id: mark.id, index: mark.index, top, message, members: [{ id: mark.id, index: mark.index, message }] });
  }
  // The NEWEST sent message always has a circle of its own at the bottom end (never hidden in the circle of an older one):
  // it is the one the reader just wrote. Crowded neighbours above it move up to keep one slot between circles.
  const newest = marks.at(-1);
  if (newest && out.length) {
    const last = out.at(-1);
    if (last.members.length > 1 && last.members.at(-1).id === newest.id) {
      const member = last.members.pop();
      out.push({ id: member.id, index: member.index, top: Math.round((total <= 1 ? 0.5 : Math.min(1, member.index / Math.max(1, total - 1))) * Math.max(0, height - slot)) + slot / 2, message: member.message, members: [member] });
    }
    for (let i = out.length - 1; i > 0; i--) if (out[i].top - out[i - 1].top < slot) out[i - 1].top = Math.max(slot / 2, out[i].top - slot);
  }
  return out;
}
/** The drawn circle that stands for the reader's place. `marks` are the drawn circles (see outlineMarks), `outline` the sent messages of the
 * whole chat ({id, index}), `loaded` the rows in the browser, `firstId` the first row that is visible. At the end of the chat it is the newest
 * circle, whatever is loaded. Otherwise the place of the first visible row in the whole chat is worked out from the nearest loaded message that is
 * in the outline (or, when the loaded rows are the END of the chat, from the total), and the circle at or above it is chosen. */
export function currentMark({ marks, outline, total, loaded, firstId, atEnd, tail = true }) {
  if (!marks.length) return undefined;
  if (atEnd) return marks.at(-1);
  const place = new Map(outline.map(mark => [mark.id, mark.index]));
  const at = firstId ? loaded.findIndex(message => message.id === firstId) : -1;
  let here;
  if (at >= 0) {
    for (let i = at; i >= 0 && here === undefined; i--) if (place.has(loaded[i].id)) here = place.get(loaded[i].id) + (at - i);
    for (let i = at + 1; i < loaded.length && here === undefined; i++) if (place.has(loaded[i].id)) here = place.get(loaded[i].id) - (i - at);
    if (here === undefined && tail && Number.isFinite(total)) here = total - loaded.length + at;
  }
  let chosen; if (here !== undefined) for (const mark of marks) if (mark.index <= here) chosen = mark;
  return chosen ?? (here === undefined ? undefined : marks[0]);
}
/** The outline of what is loaded (used when an agent cannot give the whole chat). */
export const loadedOutline = messages => ({ total: messages.length, marks: messages.flatMap((message, index) => message.role === 'user' ? [{ id: message.id, index, at: message.order ?? message.timestamp ?? message.at, text: message.text }] : []) });
/** Outline of the whole chat plus anything loaded that the outline does not know yet (sent after it was read). */
export function mergeOutline(outline, loaded) {
  if (!outline || !Array.isArray(outline.marks) || !Number.isFinite(outline.total)) return loadedOutline(loaded);
  const known = new Set(outline.marks.map(mark => mark.id)); let total = outline.total; const marks = [...outline.marks];
  // Only messages NEWER than the outline's newest mark are added: an older message the outline does not list (cut by its size
  // limit, or from another branch) must not be put at the end.
  const newest = outline.marks.length ? Number(outline.marks.at(-1).at) : -Infinity;
  const when = message => Number(message.order ?? message.timestamp ?? message.at);
  for (const message of loaded) if (message.role === 'user' && !known.has(message.id) && !(when(message) < newest)) { marks.push({ id: message.id, index: total, at: message.order ?? message.timestamp ?? message.at, text: message.text }); known.add(message.id); total++; }
  return { marks, total };
}
export function railMarks(messages, height, slot = SLOT) {
  const last = Math.max(1, messages.length - 1), marks = [], used = new Set();
  messages.forEach((message, index) => {
    if (message.role !== 'user') return;
    const top = Math.round((messages.length === 1 ? 0.5 : index / last) * Math.max(0, height - slot)) + slot / 2;
    const bucket = Math.floor(top / slot);
    if (used.has(bucket)) return; used.add(bucket);
    marks.push({ id: message.id, index, top, message });
  });
  return marks;
}

