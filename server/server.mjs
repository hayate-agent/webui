import { createServer as httpServer, request as httpRequest } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { createGzip } from 'node:zlib';
import { createSpeechService, speechFromEnvironment, SPEECH_PREFIX, boundedRequest } from './speech.mjs';
import { createWorkItemsHttp, PREFIX as WORK_ITEMS_PREFIX, MACHINE_ROUTES as WORK_ITEMS_MACHINE } from './work-items/http.mjs';
import { canonical, loopback, requireListenerTLS } from './listener.mjs';
import { accepted, assetRoot, createWebAssets, isSandboxFetch, responseDefaults } from './web-assets.mjs';
import { VOICE_PATH, voiceFromEnvironment } from './voice-audio.mjs';
import { VOICE_PROTOCOL, createVoiceSockets } from './voice-session.mjs';

// Identity checks the exact configured app redirect. The gateway additionally
// requires a marked callback from that fixed upstream and a safe URI form.
function isNativeReturn(location) {
  if (location.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(location)) return false;
  let uri; try { uri = new URL(location); } catch { return false; }
  if (uri.username || uri.password || uri.hash || !uri.searchParams.get('state')) return false;
  if (uri.protocol === 'https:') return !!uri.hostname;
  if (uri.protocol === 'http:') return loopback(uri.hostname) && uri.hostname !== 'localhost' && !!uri.port;
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(uri.protocol);
}

/** Standalone presentation process. All projects, work and credentials remain on
 * the configured agent API. No Core imports, secret vault or agent runtime. */
export async function createDashboard({ origin, upstream, desktop, piUpstream, host = '127.0.0.1', port, tls, upstreamServername, upstreamOrigin, ca, assets = assetRoot, mode = 'combined', speech = speechFromEnvironment(), voice = voiceFromEnvironment(), workItems }) {
  if (!['combined', 'api-only'].includes(mode)) throw Error('HAYATE_WEBUI_MODE must be combined or api-only');
  const publicURL = canonical(origin), backend = canonical(upstream);
  if (desktop && (host !== '127.0.0.1' || backend.hostname !== host || publicURL.hostname !== host || piUpstream || !desktop.front || !desktop.back)) throw Error('Private desktop requires loopback');
  const apiOrigin = canonical(upstreamOrigin ?? upstream);
  const piBackend = piUpstream ? canonical(piUpstream) : undefined;
  // Local PI control is deliberately unavailable on network-facing dashboards
  // until a shared authorization boundary is implemented.
  if (piBackend && (!loopback(host) || !loopback(publicURL.hostname) || piBackend.protocol !== 'http:' || piBackend.hostname !== '127.0.0.1')) throw Error('PI adapter requires a loopback-only dashboard and adapter');
  requireListenerTLS(publicURL, host, tls);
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
  const workItemsHeaders = req => ({ host: apiOrigin.host, ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
  const workItemsHttp = workItems && createWorkItemsHttp({ addon: workItems.addon, service: workItems.service, setup: workItems.setup, machineSync: workItems.machineSync, origin: publicURL.origin, operator: async req => {
    await authorizeSpeech(req);
    let agents;
    try {
      const response = await boundedRequest(new URL('/api/workspace/agents', backend), { ca, servername: upstreamServername ?? apiOrigin.hostname, timeout: 5000,
        headers: workItemsHeaders(req), max: 1024 * 1024 });
      if (response.status === 200) agents = JSON.parse(response.bytes.toString()).agents;
    } catch { /* No authoritative roster. Do not disconnect existing agents. */ }
    if (!Array.isArray(agents) || agents.some(agent => !agent || typeof agent.id !== 'string')) throw Object.assign(Error('Agent roster temporarily unavailable'), { status: 502 });
    return agents;
  }, connectAgent: async (req, agentId, input) => {
    const result = await boundedRequest(new URL(`/api/workspace/agents/${encodeURIComponent(agentId)}/request`, backend), {
      method: 'POST', ca, servername: upstreamServername ?? apiOrigin.hostname, timeout: 20000, max: 8192,
      headers: { ...workItemsHeaders(req), origin: apiOrigin.origin, 'x-hayate-webui': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'messages', input }),
    });
    if (result.status !== 200) throw Object.assign(Error('Automatic setup could not reach a compatible agent. Retry when it is online, or create a setup prompt.'), { status: result.status === 401 ? 401 : 502 });
    return JSON.parse(result.bytes.toString());
  } });
  const appName = async req => {
    if (!req.headers.cookie) return undefined;
    try {
      const response = await boundedRequest(new URL('/api/preferences', backend), { ca, servername: upstreamServername ?? apiOrigin.hostname, timeout: 3000,
        headers: { host: apiOrigin.host, cookie: req.headers.cookie }, max: 65536 });
      if (response.status !== 200) return undefined;
      return JSON.parse(response.bytes.toString()).headerTitle;
    } catch { return undefined; }
  };
  const voiceSockets = voice && createVoiceSockets({ worker: voice, authorize: authorizeSpeech,
    async peer(req, agentId, input, signal) {
      const target = new URL(`/api/workspace/agents/${encodeURIComponent(agentId)}`, backend);
      // Do not consume the durable command journal for status observation.
      const read = input.action !== 'send';
      const url = new URL(target.pathname + (read ? '/read' : '/request'), backend);
      const payload = { capability: 'messages', input };
      if (read) url.search = new URLSearchParams({ capability: payload.capability, input: JSON.stringify(input) });
      const result = await boundedRequest(url, { signal, ca, servername: upstreamServername ?? apiOrigin.hostname,
        timeout: read ? 6000 : 22000, max: 256000, method: read ? 'GET' : 'POST',
        headers: { ...workItemsHeaders(req), origin: apiOrigin.origin, 'x-hayate-webui': '1', 'content-type': 'application/json' },
        ...(read ? {} : { body: JSON.stringify(payload) }),
      });
      if (result.status !== 200) throw Error('Voice target unavailable');
      return JSON.parse(result.bytes.toString());
    },
  });
  const web = mode === 'combined' ? createWebAssets({ assets, appName }) : undefined;
  const sockets = new Set(), requests = new Set(); let closing = false;
  const handle = async (req, res) => {
    const refuse = responseDefaults(res);
    if (desktop && req.headers['x-hayate-desktop'] !== desktop.front) return refuse(403);
    if (closing) return refuse(503);
    if (req.headers.host !== publicURL.host) return refuse(403);
    const url = new URL(req.url, publicURL);
    // A listener readiness check, independent of optional backends and build artifacts.
    if (!web && url.pathname === '/healthz' && ['GET', 'HEAD'].includes(req.method)) { res.writeHead(204); return res.end(); }
    if (!web && !url.pathname.startsWith('/api/')) return refuse(404);
    // Opaque sandbox frames request these fixed public scripts cross-site.
    if (web && isSandboxFetch(req, url)) return web.sandbox(req, res, url, refuse);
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
      if (workItemsHttp && workItems.addon && url.pathname.startsWith(WORK_ITEMS_PREFIX + '/hooks/')) {
        if (req.method !== 'POST' || req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers.authorization !== undefined) return refuse(403);
        await workItemsHttp(req,res,url); return;
      }
      const machine = req.method === 'POST' && ['/api/agent-link/v1/enroll', '/api/agent-link/v1/leave', ...(workItemsHttp ? WORK_ITEMS_MACHINE : [])].includes(url.pathname)
        && !req.headers.origin && !req.headers.cookie && !req.headers['sec-fetch-site'];
      // The exact cookie-free native JSON exchange requires the one-time PKCE
      // grant instead of browser session authority. Do not relax other POSTs.
      const nativeToken = req.method === 'POST' && req.url === '/api/auth/native/token'
        && !req.headers.origin && !req.headers.cookie && !req.headers['sec-fetch-site']
        && /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '');
      if (!['GET', 'HEAD'].includes(req.method) && !machine && !device && !nativeToken && (req.headers.origin !== publicURL.origin || req.headers['x-hayate-webui'] !== '1')) return refuse(403);
      if (url.pathname === VOICE_PATH) {
        if (req.method !== 'GET') return refuse(405);
        try { await authorizeSpeech(req); } catch { return refuse(401); }
        if (!voiceSockets) {
          res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json' });
          res.end('{"available":false}'); return;
        }
        res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return;
      }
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
      if (desktop) headers['x-hayate-desktop'] = desktop.back;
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
        const location = response.headers.location;
        const redirect = typeof location === 'string' && [301, 302, 303, 307, 308].includes(response.statusCode);
        if (redirect && req.method === 'GET' && ['/api/auth/oidc/start', '/api/auth/native/start'].includes(url.pathname) && /^https:\/\//.test(location)) res.setHeader('location', location);
        if (redirect && url.pathname === '/api/auth/oidc/callback') {
          if (response.headers['x-hayate-native-return'] === '1') {
            response.resume();
            if (response.statusCode !== 302 || !isNativeReturn(location)) return refuse(502);
            res.writeHead(302, { location, 'x-hayate-native-return': '1', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
            return res.end();
          }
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
    return web.handle(req, res, url, refuse);
  };
  const server = tls ? httpsServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => { void handle(req, res).catch(() => res.destroy()); }) : httpServer((req, res) => { void handle(req, res).catch(() => res.destroy()); });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  let upgrades = 0;
  server.on('upgrade', (req, socket, head) => {
    if (desktop && req.headers['x-hayate-desktop'] !== desktop.front) return socket.destroy();
    if (req.url === VOICE_PATH) {
      if (closing || !voiceSockets || req.method !== 'GET' || req.headers.host !== publicURL.host || req.headers.origin !== publicURL.origin
        || req.headers['sec-websocket-protocol'] !== VOICE_PROTOCOL || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return socket.destroy();
      voiceSockets.upgrade(req, socket, head); return;
    }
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
      if (desktop) browserHeaders['x-hayate-desktop'] = desktop.back;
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
    const instanceId = req.headers['x-hayate-instance-id'];
    const features = String(req.headers['x-hayate-agent-features'] ?? '').split(',').map(value => value.trim());
    // durable-chat-v1 lets the backend outbox retry a chat under its stable id.
    const supported = ['stream-delta-v1', 'work-items-central-v1', 'durable-chat-v1'].filter(value => features.includes(value));
    const remote = (backend.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(req.url, backend), {
      agent: false, ca, servername: upstreamServername ?? apiOrigin.hostname,
      headers: { host: apiOrigin.host, connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': req.headers['sec-websocket-version'],
        'sec-websocket-protocol': 'hayate.agent-link.v1', authorization: req.headers.authorization, 'x-hayate-agent-id': req.headers['x-hayate-agent-id'],
        // Allow only defined negotiation values across the proxy boundary.
        ...(typeof instanceId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(instanceId) ? { 'x-hayate-instance-id': instanceId } : {}),
        ...(supported.length ? { 'x-hayate-agent-features': supported.join(',') } : {}) },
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
  return { server, reloadTLS(value) { if (closing || !server.setSecureContext) throw Error('TLS listener unavailable'); server.setSecureContext({ ...value, minVersion: 'TLSv1.2' }); }, async stop() { closing = true; speechService.stop(); voiceSockets?.stop(); const closed = new Promise(resolve => server.close(resolve)); for (const request of requests) request.destroy(); for (const socket of sockets) socket.destroy(); await closed; } };
}
