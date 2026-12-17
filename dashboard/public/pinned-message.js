import { messageTime, clock } from './ui/message-time.js';

// The newest message I sent, kept at the top of the chat while it is out of view, so the reader always knows what the agent is working on.
// It uses the same source as the timeline rail (the agent's outline of the WHOLE chat, else what is loaded), so it is right in a long chat too.
// It floats OVER the chat (no layout change): showing or hiding it never moves the history and cannot start a feedback loop with the scroll position.
export const PINNED_LENGTH = 200;
// Right at the top of the history the card would cover what is there (the "Load earlier messages" button, the first message): it steps aside.
export const TOP_CLEAR = 84;
export const clip = text => { const line = String(text ?? '').replace(/\s+/g, ' ').trim(); return line.length > PINNED_LENGTH ? line.slice(0, PINNED_LENGTH - 1) + '…' : line || '(image)'; };
/** True when any part of the row of message `id` is inside the scroller's visible area. `find(id)` returns the row element (or nothing when it is not drawn). */
export function isInView(scroller, row) {
  if (!row?.isConnected) return false;
  const area = scroller.getBoundingClientRect(), box = row.getBoundingClientRect();
  return box.bottom > area.top + 1 && box.top < area.bottom - 1;
}
export function createPinnedMessage({ source, jump, scroller }) {
  const element = document.createElement('div'); element.className = 'pinned-message'; element.hidden = true;
  const button = document.createElement('button'); button.type = 'button'; button.className = 'pinned-message-button';
  const label = document.createElement('span'), time = document.createElement('time'), text = document.createElement('span');
  label.className = 'pinned-message-label'; label.textContent = 'Your last message'; time.className = 'pinned-message-time'; text.className = 'pinned-message-text';
  const head = document.createElement('span'); head.className = 'pinned-message-head'; head.append(label, time);
  button.append(head, text); element.append(button);
  let shown = '';
  button.addEventListener('click', () => { if (shown) jump(shown); });
  let frame;
  function refresh() {
    const current = source(); const mark = current?.marks?.at(-1);
    if (!current || !mark || !element.isConnected) { if (!element.hidden) element.hidden = true; shown = ''; return; }
    const row = scroller.querySelector(`[data-history-id="${CSS.escape(mark.id)}"]`);
    if (scroller.scrollTop < TOP_CLEAR || isInView(scroller, row)) { if (!element.hidden) element.hidden = true; shown = ''; return; }
    const when = messageTime({ at: mark.at });
    // Called for every change in the chat (each live delta): write only what differs.
    const label = `Your last message${when ? ' from ' + clock(when) : ''}: ${clip(mark.text)}. Click to jump to it.`, shownText = clip(mark.text), shownTime = when ? clock(when) : '';
    shown = mark.id;
    if (text.textContent !== shownText) text.textContent = shownText;
    if (time.textContent !== shownTime) time.textContent = shownTime;
    if (time.hidden !== !when) time.hidden = !when;
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
    if (element.hidden) element.hidden = false;
  }
  const schedule = () => { if (frame) return; frame = requestAnimationFrame(() => { frame = undefined; refresh(); }); };
  scroller.addEventListener('scroll', schedule, { passive: true });
  const resize = new ResizeObserver(schedule); resize.observe(scroller);
  const watch = new MutationObserver(schedule); watch.observe(scroller, { childList: true, subtree: true });
  return { element, refresh: schedule, destroy() { resize.disconnect(); watch.disconnect(); scroller.removeEventListener('scroll', schedule); } };
}
