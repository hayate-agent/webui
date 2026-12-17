// ONE tooltip for every control that explains itself with a `title` (the symbol buttons of the dock, the Agents cards, the message
// actions, the order controls ...). The browser's own title tooltip is late (about a second), unstyled and never shown on touch or
// with the keyboard; this one appears quickly on hover AND on keyboard focus, uses the app's colours and stays inside the window.
// It works by event delegation, so every control that exists now or later gets it without being touched. While it is shown the
// element's `title` is held back (no second, native tooltip) and put back afterwards, so nothing that reads `title` breaks.
const DELAY = 350, SKIP = 'input, textarea, select, [contenteditable="true"]';

export function mountTooltips(root = document) {
  const tip = document.createElement('div');
  tip.className = 'app-tooltip'; tip.setAttribute('role', 'tooltip'); tip.id = 'app-tooltip'; tip.hidden = true;
  document.body.append(tip);
  let target, held, timer;
  const targetOf = node => node instanceof Element ? node.closest('[title], [data-tip-held]') : null;
  const place = () => {
    const box = target.getBoundingClientRect(), tipBox = tip.getBoundingClientRect(), gap = 8, margin = 6;
    let left = box.left + box.width / 2 - tipBox.width / 2;
    left = Math.max(margin, Math.min(left, innerWidth - tipBox.width - margin));
    let top = box.bottom + gap, below = true;
    if (top + tipBox.height > innerHeight - margin) { top = box.top - gap - tipBox.height; below = false; }
    tip.style.left = `${Math.round(left)}px`; tip.style.top = `${Math.round(Math.max(margin, top))}px`; tip.dataset.side = below ? 'below' : 'above';
  };
  const hide = () => {
    clearTimeout(timer); timer = undefined; if (!tip.hidden) tip.hidden = true;
    if (target && held !== undefined) { target.setAttribute('title', held); target.removeAttribute('data-tip-held'); target.removeAttribute('aria-describedby'); }
    target = undefined; held = undefined;
  };
  const show = node => {
    const text = (node.getAttribute('title') ?? '').trim();
    if (!text || node.matches(SKIP)) return;
    hide(); target = node; held = text;
    node.setAttribute('data-tip-held', ''); node.removeAttribute('title');   // no native tooltip on top of ours
    timer = setTimeout(() => {
      if (target !== node || !node.isConnected) return hide();
      tip.textContent = text; tip.hidden = false; node.setAttribute('aria-describedby', tip.id); place();
    }, DELAY);
  };
  root.addEventListener('pointerover', event => { if (event.pointerType === 'touch') return; const node = targetOf(event.target); if (node && node !== target) show(node); });
  root.addEventListener('pointerout', event => { if (target && !target.contains(event.relatedTarget)) hide(); });
  root.addEventListener('focusin', event => { const node = targetOf(event.target); if (node && node !== target && event.target.matches?.(':focus-visible')) show(node); });
  root.addEventListener('focusout', () => hide());
  root.addEventListener('pointerdown', () => hide(), true);
  root.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); }, true);
  addEventListener('scroll', () => hide(), true); addEventListener('blur', hide);
  return { element: tip, hide };
}
