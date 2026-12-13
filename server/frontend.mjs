import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { canonical, loopback, requireListenerTLS } from './listener.mjs';
import { boundedRequest } from './bounded-http.mjs';
import { createWebAssets, isSandboxFetch, responseDefaults } from './web-assets.mjs';

// The frontend serves browser files only. The optional fixed gateway is used
// for the session-specific PWA title, never for requests supplied by clients.
export async function createFrontend({ origin, gateway, host = '127.0.0.1', port, tls, ca, assets }) {
  const publicURL = canonical(origin);
  requireListenerTLS(publicURL, host, tls);
  const backend = gateway ? canonical(gateway) : undefined;
  if (backend && backend.protocol !== 'https:' && !loopback(backend.hostname)) throw Error('Remote WebUI gateway requires HTTPS');
  const appName = async req => {
    if (!backend || !req.headers.cookie) return undefined;
    try {
      const response = await boundedRequest(new URL('/api/preferences', backend), { ca, servername: publicURL.hostname, timeout: 3000,
        headers: { host: publicURL.host, cookie: req.headers.cookie }, max: 65536 });
      if (response.status !== 200) return undefined;
      return JSON.parse(response.bytes.toString()).headerTitle;
    } catch { return undefined; }
  };
  const web = createWebAssets({ assets, appName });
  let closing = false;
  const handle = async (req, res) => {
    const refuse = responseDefaults(res);
    if (closing) return refuse(503);
    if (req.headers.host !== publicURL.host) return refuse(403);
    const url = new URL(req.url, publicURL);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return refuse(404);
    if (isSandboxFetch(req, url)) return web.sandbox(req, res, url, refuse);
    const shellLaunch = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate';
    if (req.headers.origin && req.headers.origin !== publicURL.origin) return refuse(403);
    if (!shellLaunch && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return refuse(403);
    return web.handle(req, res, url, refuse);
  };
  const handler = (req, res) => { void handle(req, res).catch(() => res.destroy()); };
  const server = tls ? httpsServer({ ...tls, minVersion: 'TLSv1.2' }, handler) : httpServer(handler);
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port ?? Number(publicURL.port || (tls ? 443 : 80)), host, resolve); });
  return { server, reloadTLS(value) { if (closing || !server.setSecureContext) throw Error('TLS listener unavailable'); server.setSecureContext({ ...value, minVersion: 'TLSv1.2' }); },
    async stop() { if (closing) return; closing = true; await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}
