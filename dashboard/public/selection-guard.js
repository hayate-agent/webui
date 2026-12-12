// A live update must never destroy what the reader is selecting (to copy it) or is just about to select.
// Live rows (`[data-live]`) are re-rendered on every delta while an agent works; a replaced node loses the browser selection.
// `holds(node)`: the reader has a selection touching the node, or holds the mouse/finger down on it. The caller then keeps the old node
// and calls `defer(key, isHeld, repaint)`: the repaint runs as soon as the hold ends (selection collapsed, pointer released), so nothing
// is lost, only delayed. A forgotten selection does not freeze the live view for ever: a selection holds for HOLD_MS after the reader
// last touched it (select, drag, key), a pressed pointer holds as long as it is down.
export const HOLD_MS = 20000;
const pending = new Map();
let pressed = null, touchedAt = 0, installed = false, timer;
const now = () => Date.now();
function selectedRange() {
  const selection = typeof getSelection === 'function' ? getSelection() : null;
  return selection && selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
}
export function holds(node) {
  install();
  if (!node?.isConnected) return false;
  if (pressed && node.contains(pressed)) return true;
  const range = selectedRange();
  if (!range || now() - touchedAt > HOLD_MS) return false;
  try { return range.intersectsNode(node); } catch { return false; }
}
function flush() {
  clearTimeout(timer); timer = undefined;
  for (const [key, entry] of [...pending]) {
    if (entry.isHeld()) continue;
    pending.delete(key);
    try { entry.repaint(); } catch { /* an update that cannot run now is repaired by the next one */ }
  }
  if (pending.size) timer = setTimeout(flush, 1000);
}
function install() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  const touch = () => { touchedAt = now(); };
  document.addEventListener('pointerdown', event => { touch(); pressed = event.target instanceof Node ? event.target : null; }, true);
  const release = () => { pressed = null; touch(); setTimeout(flush, 0); };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
  document.addEventListener('dragend', release, true);
  window.addEventListener('blur', release);
  document.addEventListener('keydown', touch, true);
  document.addEventListener('selectionchange', () => { touch(); if (pending.size) setTimeout(flush, 0); });
}
/** Runs `repaint` once `isHeld()` is false; the latest repaint per key wins. */
export function defer(key, isHeld, repaint) {
  install();
  pending.set(key, { isHeld, repaint });
  if (!timer) timer = setTimeout(flush, 1000);
}
export function cancelDeferred(key) { pending.delete(key); }
