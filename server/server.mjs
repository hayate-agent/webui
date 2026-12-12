import { createServer as httpServer, request as httpRequest } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { createGzip, gzipSync, brotliCompressSync, constants as zlib } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createSpeechService, speechFromEnvironment, SPEECH_PREFIX, boundedRequest } from './speech.mjs';
import { createWorkItemsHttp, PREFIX as WORK_ITEMS_PREFIX, MACHINE_ROUTES as WORK_ITEMS_MACHINE } from './work-items/http.mjs';

const assetRoot = fileURLToPath(new URL('../dist/public/', import.meta.url));
const canonical = value => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Canonical origin required');
  return url;
};
// Text on the wire is compressed: on a slow link a 100 KB history page or the 900 KB bundle is what
// "switching chats takes forever" was made of. Static files are compressed once per file version.
const compressible = type => /^(application\/json|text\/|application\/javascript|image\/svg\+xml|application\/manifest\+json)/.test(type ?? '');
const accepted = req => { const header = String(req.headers['accept-encoding'] ?? ''); return /\bbr\b/.test(header) ? 'br' : /\bgzip\b/.test(header) ? 'gzip' : undefined; };
const staticCache = new Map();
const encoded = (key, bytes, encoding) => { const id = `${key}|${encoding}`; let hit = staticCache.get(id); if (!hit) { hit = encoding === 'br' ? brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9 } }) : gzipSync(bytes, { level: 9 }); staticCache.set(id, hit); } return hit; };
const loopback = host => ['127.0.0.1', '[::1]', 'localhost'].includes(host);

/** Standalone presentation process. All projects, work and credentials remain on
 * the configured agent API. No Core imports, secret vault or agent runtime. */
export async function createDashboard({ origin, upstream, piUpstream, host = '127.0.0.1', port, tls, upstreamServername, upstreamOrigin, ca, assets = assetRoot, speech = speechFromEnvironment(), workItems }) {
  const publicURL = canonical(origin), backend = canonical(upstream);
  const apiOrigin = canonical(upstreamOrigin ?? upstream);
  const piBackend = piUpstream ? canonical(piUpstream) : undefined;
  // Local PI control is deliberately unavailable on network-facing dashboards
  // until a shared authorization boundary is implemented.
  if (piBackend && (!loopback(host) || !loopback(publicURL.hostname) || piBackend.protocol !== 'http:' || piBackend.hostname !== '127.0.0.1')) throw Error('PI adapter requires a loopback-only dashboard and adapter');
  if (publicURL.protocol === 'https:' && !tls || publicURL.protocol === 'http:' && (!loopback(host) || !loopback(publicURL.hostname))) throw Error('Network dashboard requires TLS');
  if (backend.protocol !== 'https:' && !loopback(backend.hostname)) throw Error('Remote backend requires HTTPS');
  const speechService = createSpeechService(speech);
  const authorizeSpeech = async req => {
    const response = await boundedRequest(new URL('/api/auth', backend), { ca, servername: upstreamServername ?? apiOrigin.hostname,
      headers: { host: apiOrigin.host, ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) }, max: 4096 });
    let status; try { status = JSON.parse(response.bytes.toString()); } catch { throw Object.assign(Error('Authentication unavailable'), { status: 503 }); }
    const local = loopback(host) && loopback(publicURL.hostname);
    if (response.status !== 200 || status.authenticated !== true || (status.required !== true && !(local && status.required === false))) throw Object.assign(Error('Authentication required for speech input'), { status: 401 });
  };
  // Central Work Items (server/work-items): answered here, in the WebUI backend. The operator is the signed-in WebUI
  // session; the connected agents are that operator's roster on the agent API.
  const workItemsHttp = workItems && createWorkItemsHttp({ service: workItems.service, origin: publicURL.origin, operator: async req => {
    await authorizeSpeech(req);
    const response = await boundedRequest(new URL('/api/workspace/agents', backend), { ca, servername: upstreamServername ?? apiOrigin.hostname, timeout: 5000,
      headers: { host: apiOrigin.host, ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) }, max: 1024 * 1024 });
    if (response.status !== 200) return [];
    try { const agents = JSON.parse(response.bytes.toString()).agents; return Array.isArray(agents) ? agents : []; } catch { return []; }
  } });
  const appName = async req => {
    if (!req.headers.cookie) return undefined;
    try {
      const response = await boundedRequest(new URL('/api/preferences', backend), { ca, servername: upstreamServername ?? apiOrigin.hostname, timeout: 3000,
        headers: { host: apiOrigin.host, cookie: req.headers.cookie }, max: 65536 });
      if (response.status !== 200) return undefined;
      const title = JSON.parse(response.bytes.toString()).headerTitle;
      return typeof title === 'string' && title.length <= 60 && !/[\u0000-\u001f\u007f]/.test(title) && title.trim() ? title.trim() : undefined;
    } catch { return undefined; }
  };
  const sockets = new Set(), requests = new Set(); let closing = false;
  const handle = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    // A typed, non-empty body: Chromium on Android treats an untyped `nosniff` answer to a page load as a file and shows
    // "Download pending" instead of an error page.
    const refuse = status => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`${status}\n`); };
    if (closing) return refuse(503);
    if (req.headers.host !== publicURL.host) return refuse(403);
    const url = new URL(req.url, publicURL);
    // Agent apps (see docs/AGENT-APPS.md). Answered BEFORE the same-origin checks below: a frame with an opaque origin sends `Sec-Fetch-Site: cross-site`
    // for its own scripts, and these are fixed public files (GET only, no cookie is ever needed or read).
    // Agent apps: a page and its scripts for a SANDBOXED iframe. The frame has an opaque origin (no `allow-same-origin`),
    // so it can neither read this page nor use the operator's session; that, not the CSP below, is the isolation. Its CSP is wide on purpose:
    // an app may use any library and the internet. Scripts of an opaque origin load as CORS requests, hence the open CORS header on the static files.
    if (req.method === 'GET' && (url.pathname === '/app-sandbox.html' || url.pathname.startsWith('/app-sandbox/'))) {
      const isPage = url.pathname === '/app-sandbox.html', name = isPage ? 'app-sandbox.html' : url.pathname.slice('/app-sandbox/'.length);
      if (!isPage && !/^[A-Za-z0-9._-]{1,80}\.js$/.test(name)) return refuse(404);
      try {
        const full = isPage ? path.join(assets, name) : path.join(assets, 'app-sandbox', name);
        const bytes = await readFile(full); const info = await stat(full);
        if (isPage) {
          res.removeHeader('X-Frame-Options');
          res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' blob: 'unsafe-inline' 'unsafe-eval' https:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: https:; font-src 'self' data: https:; media-src data: blob: https:; connect-src https: wss: data: blob:; worker-src blob:; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
        } else res.setHeader('Access-Control-Allow-Origin', '*');
        const type = isPage ? 'text/html' : 'text/javascript'; const encoding = bytes.length > 1024 ? accepted(req) : undefined;
        const headers = { 'Content-Type': `${type}; charset=utf-8`, Vary: 'Accept-Encoding' };
        if (!encoding) { res.writeHead(200, headers); return res.end(bytes); }
        res.writeHead(200, { ...headers, 'Content-Encoding': encoding }); return res.end(encoded(`${full}|${info.mtimeMs}|${info.size}`, bytes, encoding));
      } catch { return refuse(404); }
    }
    const device = ['/api/browser/v1/pairings/claim', '/api/browser/v1/tickets'].includes(url.pathname);
    const extensionOrigin = !req.headers.origin || /^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(req.headers.origin);
    if (device) {
      if (!extensionOrigin || req.headers.cookie) return refuse(403);
      if (!['POST', 'OPTIONS'].includes(req.method)) return refuse(405);
    } else {
      if (req.headers.origin && req.headers.origin !== publicURL.origin) return refuse(403);
      // The OpenID Connect callback is the provider's cross-site top-level redirect (GET). Its state is
      // single-use and bound to the starting browser by the backend; every other cross-site request stays refused.
      const oidcCallback = req.method === 'GET' && url.pathname === '/api/auth/oidc/callback';
      // Opening the installed app from the home screen is a cross-site page load on Android: Brave 1.101 sends
      // `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: empty`. The static shell carries no
      // state and cannot be framed (frame-ancestors 'none', X-Frame-Options DENY), so its page loads pass; the API stays
      // same-origin only.
      const shellLaunch = req.method === 'GET' && !url.pathname.startsWith('/api/') && req.headers['sec-fetch-mode'] === 'navigate';
      if (!oidcCallback && !shellLaunch && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return refuse(403);
    }
    if (url.pathname.startsWith('/api/')) {
      // PUT only for the operator settings of the Work Items due-task dispatch; everything else keeps the narrow method set.
      const dueSettings = req.method === 'PUT' && url.pathname === '/api/workspace/work-items/due';
      if (!device && !dueSettings && !['GET', 'HEAD', 'POST', 'DELETE'].includes(req.method)) return refuse(405);
      const machine = req.method === 'POST' && ['/api/agent-link/v1/enroll', '/api/agent-link/v1/leave', ...(workItemsHttp ? WORK_ITEMS_MACHINE : [])].includes(url.pathname)
        && !req.headers.origin && !req.headers.cookie && !req.headers['sec-fetch-site'];
      if (!['GET', 'HEAD'].includes(req.method) && !machine && !device && (req.headers.origin !== publicURL.origin || req.headers['x-hayate-webui'] !== '1')) return refuse(403);
      if (url.pathname === SPEECH_PREFIX || url.pathname.startsWith(SPEECH_PREFIX + '/')) {
        await speechService.handle(req, res, url, () => authorizeSpeech(req)); return;
      }
      if (workItemsHttp && (url.pathname === WORK_ITEMS_PREFIX || url.pathname.startsWith(WORK_ITEMS_PREFIX + '/'))) {
        // Agent tokens are only accepted on the machine routes; browser routes need the operator session.
        if (WORK_ITEMS_MACHINE.includes(url.pathname) && !machine) return refuse(403);
        await workItemsHttp(req, res, url); return;
      }
      const isPi = url.pathname.startsWith('/api/pi/');
      if (isPi && !piBackend) return refuse(404);
      const target = isPi ? piBackend : backend;
      const targetOrigin = isPi ? piBackend : apiOrigin;
      const headers = { host: targetOrigin.host };
      for (const name of ['content-type', 'content-length', 'cookie', 'origin', 'x-hayate-webui', 'sec-fetch-site', 'last-event-id', 'if-none-match']) if (req.headers[name]) headers[name] = req.headers[name];
      if ((machine || device) && req.headers.authorization) headers.authorization = req.headers.authorization;
      if (device) {
        for (const name of ['access-control-request-method', 'access-control-request-headers']) if (req.headers[name]) headers[name] = req.headers[name];
      }
      if (headers.origin && !device) headers.origin = targetOrigin.origin;
      if (isPi) delete headers.cookie;
      const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
      if (req.headers['if-none-match']) headers['if-none-match'] = req.headers['if-none-match'];
      const remote = request(new URL(url.pathname + url.search, target), { method: req.method, headers, agent: false, ca: isPi ? undefined : ca, servername: isPi ? undefined : upstreamServername ?? apiOrigin.hostname }, response => {
        if (response.headers['content-type']?.startsWith('text/event-stream')) remote.setTimeout(0);
        for (const name of ['content-type', 'cache-control', 'set-cookie', 'etag', 'vary', 'clear-site-data']) if (response.headers[name]) res.setHeader(name, response.headers[name]);
        // Single sign-on redirects: only to the provider (absolute https) from the start endpoint, and
        // only back into this WebUI (a path) from the callback. Every other redirect is dropped.
        const location = response.headers.location;
        const redirect = typeof location === 'string' && [301, 302, 303, 307, 308].includes(response.statusCode);
        if (redirect && url.pathname === '/api/auth/oidc/start' && /^https:\/\//.test(location)) res.setHeader('location', location);
        if (redirect && url.pathname === '/api/auth/oidc/callback') {
          // A redirect would keep the provider's cross-site chain (and be refused above). Continue with a
          // same-origin navigation from this page instead; only a same-site path is accepted.
          response.resume();
          const target = /^\/(?![\/\\])[^\s"'<>]*$/.test(location) ? location : '/';
          res.removeHeader('content-type'); res.removeHeader('etag');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'" });
          res.end(`<!doctype html><meta http-equiv="refresh" content="0;url=${target.replaceAll('&', '&amp;')}"><title>Signing in…</title>`); return;
        }
        if (device) {
          res.removeHeader('set-cookie');
          for (const name of ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers']) if (response.headers[name]) res.setHeader(name, response.headers[name]);
        }
        response.on('error', () => res.destroy());
        // JSON answers (history pages, lists) are gzipped; event streams and empty answers never are.
        const type = response.headers['content-type'] ?? '';
        if (response.statusCode === 200 && /^application\/json/.test(type) && !response.headers['content-encoding'] && accepted(req)) {
          if (response.headers.etag && !response.headers.etag.startsWith('W/')) res.setHeader('etag', 'W/' + response.headers.etag);
          res.setHeader('content-encoding', 'gzip'); res.setHeader('vary', [response.headers.vary, 'Accept-Encoding'].filter(Boolean).join(', '));
          res.writeHead(200); const gzip = createGzip({ level: 6 }); gzip.on('error', () => res.destroy()); response.pipe(gzip).pipe(res); return;
        }
        res.writeHead(response.statusCode); response.pipe(res);
      });
      requests.add(remote); remote.once('close', () => requests.delete(remote));
      remote.setTimeout(45000, () => remote.destroy());
      remote.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('{"error":"Agent API unavailable; no request automatically retried"}'); } else res.destroy(); });
      res.once('close', () => remote.destroy()); req.once('aborted', () => remote.destroy());
      req.pipe(remote); return;
    }
    if (req.method !== 'GET') return refuse(405);
    const file = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/markdown-vendor.js': ['markdown-vendor.js', 'text/javascript'], '/dashboard.js': ['dashboard.js', 'text/javascript'], '/speech-request.js': ['speech-request.js', 'text/javascript'], '/startup-request.js': ['startup-request.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/themes.css': ['themes.css', 'text/css'], '/workspace-polish.css': ['workspace-polish.css', 'text/css'], '/chat-output.css': ['chat-output.css', 'text/css'], '/components.css': ['components.css', 'text/css'], '/chat-surface.css': ['chat-surface.css', 'text/css'], '/mobile.css': ['mobile.css', 'text/css'], '/build-info.json': ['build-info.json', 'application/json'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'], '/favicon.ico': ['favicon.ico', 'image/x-icon'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon-maskable-192.png': ['icon-maskable-192.png', 'image/png'], '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'], '/sw.js': ['sw.js', 'text/javascript'] }[url.pathname];
    if (!file) return refuse(404);
    if (url.pathname === '/manifest.webmanifest') {
      // The dashboard title also names the installed app. Fetch it with the operator session; anonymous requests keep the default.
      // Do not cache either variant: the title can change and this URL is shared by signed-in and anonymous clients.
      try {
        const manifest = JSON.parse(await readFile(path.join(assets, file[0]), 'utf8')); const name = await appName(req);
        if (name) { manifest.name = name; manifest.short_name = name; }
        res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, 'Cache-Control': 'private, no-store', Vary: 'Cookie' });
        return res.end(JSON.stringify(manifest, null, 2));
      } catch { return refuse(503); }
    }
    try {
      const full = path.join(assets, file[0]); const bytes = await readFile(full); const info = await stat(full);
      const headers = { 'Content-Type': `${file[1]}; charset=utf-8`, Vary: 'Accept-Encoding' }; const encoding = bytes.length > 1024 && compressible(file[1]) ? accepted(req) : undefined;
      if (!encoding) { res.writeHead(200, headers); return res.end(bytes); }
      res.writeHead(200, { ...headers, 'Content-Encoding': encoding }); res.end(encoded(`${full}|${info.mtimeMs}|${info.size}`, bytes, encoding));
    }
    catch { refuse(503); }
  };
  const server = tls ? httpsServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => { void handle(req, res).catch(() => res.destroy()); }) : httpServer((req, res) => { void handle(req, res).catch(() => res.destroy()); });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  let upgrades = 0;
  server.on('upgrade', (req, socket, head) => {
    const device = req.url === '/api/browser/v1/socket';
    if (req.url === '/api/workspace/live' || device) {
      const protocol = device ? 'hayate.browser.v1' : 'hayate.workspace.v1';
      const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim());
      const allowed = device
        ? (!req.headers.origin || /^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(req.headers.origin)) && !req.headers.cookie
          && offered.includes(protocol) && offered.some(value => /^ticket\.[A-Za-z0-9_-]+$/.test(value))
          && req.headers.upgrade?.toLowerCase() === 'websocket' && req.headers['sec-websocket-version'] === '13'
          && /^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')
        : req.headers.origin === publicURL.origin && req.headers['sec-websocket-protocol'] === protocol;
      if (closing || upgrades >= 32 || req.method !== 'GET' || req.headers.host !== publicURL.host || !allowed) { socket.destroy(); return; }
      upgrades++;
      const browserHeaders = { host: apiOrigin.host, connection: 'Upgrade', upgrade: 'websocket' };
      if (device) { if (req.headers.origin) browserHeaders.origin = req.headers.origin; }
      else { browserHeaders.origin = apiOrigin.origin; browserHeaders.cookie = req.headers.cookie ?? ''; }
      for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']) browserHeaders[name] = req.headers[name];
      const remote = (backend.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(req.url, backend), { agent: false, ca, servername: upstreamServername ?? apiOrigin.hostname, headers: browserHeaders });
      requests.add(remote); remote.once('close', () => requests.delete(remote));
      const timer = setTimeout(() => { remote.destroy(); socket.destroy(); }, 10000);
      let upstream;
      remote.on('upgrade', (response, connection, initial) => {
        clearTimeout(timer); upstream = connection;
        if (closing || socket.destroyed || response.statusCode !== 101 || response.headers['sec-websocket-protocol'] !== protocol) { connection.destroy(); socket.destroy(); return; }
        sockets.add(connection); connection.once('close', () => sockets.delete(connection));
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + response.headers['sec-websocket-accept'] + '\r\nSec-WebSocket-Protocol: ' + protocol + '\r\n\r\n');
        if (head.length) connection.write(head); if (initial.length) socket.write(initial);
        connection.on('error', () => socket.destroy()); socket.on('error', () => connection.destroy()); connection.pipe(socket); socket.pipe(connection);
      });
      remote.on('response', response => { response.resume(); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
      remote.on('error', () => socket.destroy());
      socket.once('close', () => { clearTimeout(timer); upgrades--; remote.destroy(); upstream?.destroy(); });
      remote.end(); return;
    }
    if (closing || upgrades >= 32 || req.method !== 'GET' || req.url !== '/api/agent-link/v1/connect'
      || req.headers.host !== publicURL.host || req.headers.origin || req.headers.cookie || req.headers['sec-fetch-site']
      || req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')
      || !/^Bearer [A-Za-z0-9_-]{43}$/.test(req.headers.authorization ?? '')
      || !/^[a-f0-9-]{36}$/.test(req.headers['x-hayate-agent-id'] ?? '') || req.headers['sec-websocket-protocol'] !== 'hayate.agent-link.v1') { socket.destroy(); return; }
    upgrades++; let upstream;
    const remote = (backend.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(req.url, backend), {
      agent: false, ca, servername: upstreamServername ?? apiOrigin.hostname,
      headers: { host: apiOrigin.host, connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': req.headers['sec-websocket-version'],
        'sec-websocket-protocol': 'hayate.agent-link.v1', authorization: req.headers.authorization, 'x-hayate-agent-id': req.headers['x-hayate-agent-id'],
        // Forward only the known negotiation token, never arbitrary client headers.
        ...(String(req.headers['x-hayate-agent-features'] ?? '').split(',').some(value => value.trim() === 'stream-delta-v1') ? { 'x-hayate-agent-features': 'stream-delta-v1' } : {}) },
    });
    requests.add(remote); remote.once('close', () => requests.delete(remote));
    const timer = setTimeout(() => { remote.destroy(); socket.destroy(); }, 10000);
    remote.on('upgrade', (response, connection, initial) => {
      clearTimeout(timer); upstream = connection;
      if (closing || socket.destroyed || response.statusCode !== 101 || response.headers['sec-websocket-protocol'] !== 'hayate.agent-link.v1') { connection.destroy(); socket.destroy(); return; }
      sockets.add(connection); connection.once('close', () => sockets.delete(connection));
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + response.headers['sec-websocket-accept'] + '\r\nSec-WebSocket-Protocol: hayate.agent-link.v1\r\n\r\n');
      if (head.length) connection.write(head); if (initial.length) socket.write(initial);
      connection.on('error', () => socket.destroy()); connection.on('close', () => socket.destroy()); socket.on('error', () => connection.destroy());
      connection.pipe(socket); socket.pipe(connection);
    });
    remote.on('response', response => { response.resume(); clearTimeout(timer); socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); });
    remote.on('error', () => { clearTimeout(timer); socket.destroy(); });
    socket.once('close', () => { clearTimeout(timer); upgrades--; remote.destroy(); upstream?.destroy(); });
    remote.end();
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port ?? Number(publicURL.port || (tls ? 443 : 80)), host, resolve); });
  return { server, reloadTLS(value) { if (closing || !server.setSecureContext) throw Error('TLS listener unavailable'); server.setSecureContext({ ...value, minVersion: 'TLSv1.2' }); }, async stop() { closing = true; speechService.stop(); const closed = new Promise(resolve => server.close(resolve)); for (const request of requests) request.destroy(); for (const socket of sockets) socket.destroy(); await closed; } };
}
