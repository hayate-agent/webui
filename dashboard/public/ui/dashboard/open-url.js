// `@OpenUrl("https://…")` in a dashboard button opens the link in a new browser tab.
// Only plain web links (http/https) are opened, without referrer or opener, so a generated block cannot
// run script (`javascript:`), read local files, or reach back into this page through `window.opener`.
export const MAX_URL = 4000;
export function cleanUrl(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > MAX_URL) return undefined;
  let url;
  try { url = new URL(text); } catch { return undefined; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.username || url.password) return undefined;
  return url.href;
}
export function openUrl(value, open = globalThis.window?.open?.bind(globalThis.window)) {
  const href = cleanUrl(value);
  if (!href || typeof open !== 'function') return false;
  const opened = open(href, '_blank', 'noopener,noreferrer');
  if (opened) try { opened.opener = null; } catch { /* cross-origin: already detached */ }
  return true;
}
