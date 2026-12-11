// Touch gestures familiar from native messengers, phone and tablet:
//  - swipe in from the left screen edge opens the conversation drawer (phone layout), the drawer follows the finger;
//  - swipe the open drawer (or the dimmed chat beside it) to the left closes it;
//  - swipe a message to the right to reply to it (the same action as its "Reply" button).
// Only touch input (Pointer Events with pointerType "touch") is handled; mouse and pen keep their normal behaviour.
// Vertical scrolling always wins: a gesture is only taken over once the finger clearly moves sideways, and the
// listeners are passive, so scrolling is never delayed. Text selection, pinch-zoom and long-press stay native.
import { setDrawerOpen, drawerOpen, isDrawerLayout } from './mobile-nav.js';

import { EDGE, COMMIT, REPLY_DISTANCE, classify, commits } from './gesture-logic.js';

const interactive = 'input, textarea, select, [contenteditable="true"], .bui-composer, pre, .tui-tool, .openui-block, [data-image-slot], .table-scroll, table, .reaction-picker, .message-actions';

export function installTouchGestures(root = document) {
  if (root.documentElement?.dataset.touchGestures) return; root.documentElement && (root.documentElement.dataset.touchGestures = 'on');
  let gesture;   // { kind, id, x0, y0, t0, axis, ... }
  const aside = () => root.querySelector('aside');
  const drawerWidth = () => aside()?.getBoundingClientRect().width || 300;
  const setDrag = (offset, progress) => {
    const body = root.body;
    if (offset === undefined) { body.removeAttribute('data-nav-dragging'); body.style.removeProperty('--drawer-drag'); body.style.removeProperty('--drawer-progress'); return; }
    body.setAttribute('data-nav-dragging', ''); body.style.setProperty('--drawer-drag', `${Math.round(offset)}px`); body.style.setProperty('--drawer-progress', progress.toFixed(3));
  };
  const resetRow = row => { if (!row) return; row.style.removeProperty('--swipe-x'); row.removeAttribute('data-swiping'); row.removeAttribute('data-swipe-armed'); };

  root.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' || !event.isPrimary) return;
    gesture = undefined;
    const target = event.target instanceof Element ? event.target : null;
    const start = { id: event.pointerId, x0: event.clientX, y0: event.clientY, t0: event.timeStamp, axis: undefined };
    if (isDrawerLayout()) {
      if (drawerOpen()) { if (!target?.closest('input, textarea, select')) gesture = { ...start, kind: 'close' }; return; }
      if (event.clientX <= EDGE && !root.querySelector('dialog[open], .ui-menu-content, [role=menu]')) { gesture = { ...start, kind: 'open' }; return; }
    }
    const row = target?.closest('.ui-chat-message');
    if (row && !target.closest(interactive) && row.querySelector(':scope > .message-actions [data-message-action=reply]')) gesture = { ...start, kind: 'reply', row };
  }, { passive: true });

  root.addEventListener('pointermove', event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const dx = event.clientX - gesture.x0, dy = event.clientY - gesture.y0;
    if (!gesture.axis) { gesture.axis = classify(dx, dy); if (!gesture.axis) return; if (gesture.axis === 'scroll') { gesture = undefined; return; } }
    gesture.dx = dx; gesture.lastT = event.timeStamp;
    const width = drawerWidth();
    if (gesture.kind === 'open') { const shown = Math.max(0, Math.min(width, dx)); setDrag(shown - width, shown / width); }
    else if (gesture.kind === 'close') { const hidden = Math.max(0, Math.min(width, -dx)); setDrag(-hidden, 1 - hidden / width); }
    else {
      const x = Math.max(0, Math.min(REPLY_DISTANCE * 1.3, dx));
      gesture.row.setAttribute('data-swiping', ''); gesture.row.style.setProperty('--swipe-x', `${Math.round(x)}px`);
      const armed = x >= REPLY_DISTANCE; if (armed !== gesture.row.hasAttribute('data-swipe-armed')) { gesture.row.toggleAttribute('data-swipe-armed', armed); if (armed) navigator.vibrate?.(8); }
    }
  }, { passive: true });

  // The browser takes the touch over for its own panning when it decides to scroll: the gesture is abandoned.
  const finish = event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const current = gesture; gesture = undefined;
    if (current.kind === 'reply') resetRow(current.row);
    else setDrag(undefined);
    if (current.axis !== 'horizontal' || event.type === 'pointercancel') return;
    const elapsed = Math.max(1, (current.lastT ?? event.timeStamp) - current.t0), dx = current.dx ?? 0, speed = Math.abs(dx) / elapsed;
    if (current.kind === 'open' && dx > 0) { if (commits(dx, drawerWidth() * COMMIT, speed)) setDrawerOpen(true); }
    else if (current.kind === 'close' && dx < 0) { if (commits(-dx, drawerWidth() * COMMIT, speed)) setDrawerOpen(false); }
    else if (current.kind === 'reply' && dx >= REPLY_DISTANCE) current.row.querySelector(':scope > .message-actions [data-message-action=reply]')?.click();
  };
  root.addEventListener('pointerup', finish, { passive: true });
  root.addEventListener('pointercancel', finish, { passive: true });
}
