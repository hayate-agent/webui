// Service worker of the installable WebUI (PWA). Deliberately conservative:
//  - The app shell (HTML, scripts, styles, icons) is fetched from the NETWORK FIRST, so a deployment is live at the next load
//    exactly as without a service worker; the cached copy is only used when the network is unreachable (offline start,
//    a tunnel, a train). Update metadata and authenticated version history are never in this cache.
//  - API calls, live sockets, event streams, auth and every other request are never touched (no caching of private data).
//  - A new worker takes over at once and removes caches of older shell versions.
// The session-dependent manifest is fetched directly, never stored with the offline shell.
const CACHE = 'hayate-shell-v5';
const SHELL = ['/', '/app.js', '/devices.js', '/update-center.js', '/workspace-sdk.js', '/startup-request.js', '/agent-administration.js', '/dashboard.js', '/speech-request.js', '/markdown-vendor.js', '/style.css', '/themes.css', '/workspace-polish.css', '/chat-output.css', '/components.css', '/chat-surface.css', '/mobile.css', '/favicon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-192.png', '/icon-maskable-512.png', '/apple-touch-icon.png'];
const SHELL_SET = new Set(SHELL);

self.addEventListener('install', event => {
  // Best effort: a missing file must not block the installation (the shell then fills itself on the next online load).
  event.waitUntil(caches.open(CACHE).then(cache => Promise.allSettled(SHELL.map(path => cache.add(new Request(path, { cache: 'no-store' }))))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('hayate-shell-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

const shellPath = request => {
  if (request.method !== 'GET') return undefined;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return undefined;
  if (request.mode === 'navigate') return url.pathname === '/' ? '/' : undefined;   // other pages (sign-in callbacks ...) stay untouched
  return SHELL_SET.has(url.pathname) ? url.pathname : undefined;
};

self.addEventListener('fetch', event => {
  const path = shellPath(event.request); if (!path) return;   // not ours: the browser handles it as without a worker
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.ok && response.type === 'basic') { const copy = response.clone(); event.waitUntil(caches.open(CACHE).then(cache => cache.put(path, copy)).catch(() => {})); }
      return response;
    } catch (error) {
      const cached = await caches.match(path, { cacheName: CACHE }); if (cached) return cached;
      throw error;
    }
  })());
});
