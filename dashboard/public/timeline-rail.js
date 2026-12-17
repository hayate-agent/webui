import { preview } from './my-messages.js';
import { messageTime, clock } from './ui/message-time.js';
import { outlineMarks, currentMark } from './rail-marks.js';

// A thin vertical line at the right edge of the chat: one circle per message the operator sent.
// Hover (or keyboard focus) shows the message and its time, a click scrolls the chat there.
// It shows the sent messages of the WHOLE chat (the agent's outline), never the DOM rows, so it stays correct while the
// history viewport virtualizes and it works for chats far longer than what is loaded. Circles closer than SLOT px share one circle so they stay clickable.
export function createTimelineRail({ source, jump, scroller }) {
  const element = document.createElement('nav'); element.className = 'timeline-rail'; element.setAttribute('aria-label', 'Messages I sent'); element.hidden = true;
  const line = document.createElement('div'); line.className = 'timeline-rail-line'; line.setAttribute('aria-hidden', 'true');
  const tip = document.createElement('div'); tip.className = 'timeline-rail-tip'; tip.setAttribute('role', 'tooltip'); tip.hidden = true;
  const tipTime = document.createElement('time'), tipText = document.createElement('span'); tip.append(tipTime, tipText);
  element.append(line, tip);
  let marks = [], dots = new Map(), frame, lastKey = '';
  const showTip = mark => {
    const when = messageTime(mark.message);
    tipTime.textContent = when ? clock(when) : ''; tipTime.hidden = !when; tipText.textContent = preview(mark.message.text) + (mark.members.length > 1 ? `  (+${mark.members.length - 1} more here, click again for the next)` : '');
    tip.hidden = false; tip.style.top = `${mark.top}px`;
  };
  const hideTip = () => { if (!tip.hidden) tip.hidden = true; };
  function active() {
    const current = source(); if (!current) return;
    // Where the reader is, by the place in the WHOLE chat (the outline), never by what happens to be loaded: a tool-heavy chat loads
    // 64 rows that may contain no message of mine at all, and the newest one may lie outside them.
    const first = current.viewport.firstVisibleId?.(); const loaded = current.loaded ?? [];
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 8;
    const chosen = currentMark({ marks, outline: current.marks ?? [], total: current.total, loaded, firstId: first, atEnd, tail: current.tail !== false });
    for (const [id, dot] of dots) { const on = chosen?.id === id; dot.classList.toggle('is-current', on); if (on !== dot.hasAttribute('aria-current')) { if (on) dot.setAttribute('aria-current', 'true'); else dot.removeAttribute('aria-current'); } }
  }
  function refresh() {
    const current = source();
    if (!current || !element.isConnected) { if (!element.hidden) element.hidden = true; lastKey = ''; return; }
    // A hidden rail has no height: show it BEFORE measuring when there is something to show. (Measuring the scroller instead placed every circle
    // for a wrong height, and the resize that followed placed them all again and dropped circles - one under the pointer, too.)
    if (element.hidden && current.marks?.length) element.hidden = false;
    const height = element.clientHeight || scroller.clientHeight;
    const next = outlineMarks(current.marks, current.total, height);
    if (element.hidden !== (next.length === 0)) element.hidden = next.length === 0;
    const key = `${height}|${next.map(mark => `${mark.id}:${mark.top}`).join(',')}`;
    if (key !== lastKey) {
      lastKey = key; marks = next; hideTip();
      // Circles are reused by message id and only moved: a circle under the pointer must survive a relayout.
      const keep = new Map();
      for (const mark of marks) {
        let dot = dots.get(mark.id);
        if (!dot) {
          dot = document.createElement('button'); dot.type = 'button'; dot.className = 'timeline-rail-dot'; dot.dataset.messageId = mark.id;
          dot.addEventListener('pointerenter', () => showTip(dot._mark)); dot.addEventListener('focus', () => showTip(dot._mark));
          dot.addEventListener('pointerleave', hideTip); dot.addEventListener('blur', hideTip);
          // Crowded messages share one circle: each click goes to the next one of the group.
          dot.addEventListener('click', () => { const members = dot._mark.members; dot._cursor = ((dot._cursor ?? -1) + 1) % members.length; jump(members[dot._cursor].id); });
        }
        dot._mark = mark; if (dot.style.top !== `${mark.top}px`) dot.style.top = `${mark.top}px`;
        const label = `Message sent ${clock(messageTime(mark.message)) || ''}: ${preview(mark.message.text)}`.replace(' : ', ': ');
        if (dot.getAttribute('aria-label') !== label) dot.setAttribute('aria-label', label);
        keep.set(mark.id, dot);
      }
      for (const [id, dot] of dots) if (!keep.has(id)) dot.remove();
      dots = keep;
      for (const dot of dots.values()) if (dot.parentNode !== element) element.append(dot);
    }
    active();
  }
  const schedule = () => { if (frame) return; frame = requestAnimationFrame(() => { frame = undefined; refresh(); }); };
  scroller.addEventListener('scroll', schedule, { passive: true });
  const resize = new ResizeObserver(schedule); resize.observe(element);
  // Chat content is swapped via replaceChildren on the scroller: re-evaluate then.
  const watch = new MutationObserver(schedule); watch.observe(scroller, { childList: true });
  return { element, refresh: schedule, destroy() { resize.disconnect(); watch.disconnect(); scroller.removeEventListener('scroll', schedule); } };
}
