// Installable app (PWA): registers the service worker (sw.js: network first, offline fallback for the app shell only) and
// keeps the browser/OS chrome colour (`theme-color`, the status bar of the installed app) in step with the page's light or
// dark appearance, so the app looks native in both.
export function registerServiceWorker(nav = globalThis.navigator) {
  if (!nav?.serviceWorker || !globalThis.isSecureContext) return undefined;
  const register = () => nav.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => undefined);
  if (document.readyState === 'complete') return register();
  return new Promise(resolve => window.addEventListener('load', () => resolve(register()), { once: true }));
}

/** The chrome colour for the page's current appearance: the page background (not the brand green) so header and status bar merge. */
export function themeColor(doc = document) {
  return getComputedStyle(doc.body).getPropertyValue('--bg').trim() || '#fafaf8';
}

export function syncThemeColor(doc = document) {
  let meta = doc.querySelector('meta[name="theme-color"]:not([media])');
  if (!meta) { meta = doc.createElement('meta'); meta.name = 'theme-color'; doc.head.append(meta); }
  const apply = () => { const color = themeColor(doc); if (meta.content !== color) meta.content = color; };
  apply();
  new MutationObserver(apply).observe(doc.body, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });
  matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', apply);
  return apply;
}
