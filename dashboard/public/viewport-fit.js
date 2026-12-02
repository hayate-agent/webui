// The on-screen keyboard must never cover the composer. Browsers differ: Chrome on Android
// (default) and Safari on iOS draw the keyboard OVER the page and shrink only the *visual*
// viewport, so `100dvh` stays as tall as before and the bottom of the layout (the composer)
// sits behind the keyboard. The page therefore follows the visual viewport: its height goes into
// --vv-height (used by the body height in the stylesheets) and the page is kept at the top, so
// the composer is the last thing above the keyboard. Where the browser already resizes the
// layout (interactive-widget=resizes-content, Firefox), both heights are equal and nothing changes.
export function createViewportFit({ win = window, root = document.documentElement } = {}) {
  const vv = win.visualViewport;
  if (!vv) return { stop() {}, update() {} };
  let frame = 0;
  const update = () => {
    frame = 0;
    // Pinch-zoom also shrinks the visual viewport, but the layout must not follow it then:
    // vv.height is in zoomed pixels, so it is scaled back to layout pixels (scale 1 = no change),
    // and a zoomed page is left alone (the user is looking at a part of it on purpose).
    if (vv.scale > 1.01) { root.style.removeProperty('--vv-height'); return; }
    const height = Math.round(vv.height * (vv.scale || 1));
    if (!(height > 0)) return;
    root.style.setProperty('--vv-height', `${height}px`);
    // The browser may scroll the (non-scrollable) page to reveal the focused field; undo it.
    if (vv.offsetTop > 0 || win.scrollY > 0) win.scrollTo(0, 0);
  };
  const schedule = () => { if (!frame) frame = win.requestAnimationFrame(update); };
  vv.addEventListener('resize', schedule); vv.addEventListener('scroll', schedule);
  win.addEventListener('orientationchange', schedule); win.addEventListener('resize', schedule);
  update();
  return {
    update,
    stop() {
      vv.removeEventListener('resize', schedule); vv.removeEventListener('scroll', schedule);
      win.removeEventListener('orientationchange', schedule); win.removeEventListener('resize', schedule);
      if (frame) win.cancelAnimationFrame(frame);
      root.style.removeProperty('--vv-height');
    }
  };
}
