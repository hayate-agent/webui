import { readFile, stat } from 'node:fs/promises';
import { gzipSync, brotliCompressSync, constants as zlib } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const assetRoot = fileURLToPath(new URL('../dist/public/', import.meta.url));

const compressible = type => /^(application\/json|text\/|application\/javascript|image\/svg\+xml|application\/manifest\+json)/.test(type ?? '');
export const accepted = req => { const header = String(req.headers['accept-encoding'] ?? ''); return /\bbr\b/.test(header) ? 'br' : /\bgzip\b/.test(header) ? 'gzip' : undefined; };
const staticCache = new Map();
const encoded = (key, bytes, encoding) => { const id = `${key}|${encoding}`; let hit = staticCache.get(id); if (!hit) { hit = encoding === 'br' ? brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9 } }) : gzipSync(bytes, { level: 9 }); staticCache.set(id, hit); } return hit; };

export function responseDefaults(res) {
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  // A typed, non-empty body: Chromium on Android treats an untyped `nosniff` answer to a page load as a file and shows
  // "Download pending" instead of an error page.
  return status => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`${status}\n`); };
}

export function createWebAssets({ assets = assetRoot, appName }) {
  const sandbox = async (req, res, url, refuse) => {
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
    throw Error('Not a sandbox route');
  };
  const handle = async (req, res, url, refuse) => {
    if (req.method !== 'GET') return refuse(405);
    const file = Object.assign(Object.create(null), { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/project-board.js': ['project-board.js', 'text/javascript'], '/project-automation.js': ['project-automation.js', 'text/javascript'], '/update-center.js': ['update-center.js', 'text/javascript'], '/workspace-sdk.js': ['workspace-sdk.js', 'text/javascript'], '/markdown-vendor.js': ['markdown-vendor.js', 'text/javascript'], '/devices.js': ['devices.js', 'text/javascript'], '/dashboard.js': ['dashboard.js', 'text/javascript'], '/mermaid.html': ['mermaid.html', 'text/html'], '/speech-request.js': ['speech-request.js', 'text/javascript'], '/speech-settings.js': ['speech-settings.js', 'text/javascript'], '/work-items-due-settings.js': ['work-items-due-settings.js', 'text/javascript'], '/agent-administration.js': ['agent-administration.js', 'text/javascript'], '/startup-request.js': ['startup-request.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/themes.css': ['themes.css', 'text/css'], '/workspace-polish.css': ['workspace-polish.css', 'text/css'], '/chat-output.css': ['chat-output.css', 'text/css'], '/components.css': ['components.css', 'text/css'], '/chat-surface.css': ['chat-surface.css', 'text/css'], '/mobile.css': ['mobile.css', 'text/css'], '/build-info.json': ['build-info.json', 'application/json'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'], '/favicon.ico': ['favicon.ico', 'image/x-icon'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon-maskable-192.png': ['icon-maskable-192.png', 'image/png'], '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'], '/sw.js': ['sw.js', 'text/javascript'] })[url.pathname];
    if (!file) return refuse(404);
    if (url.pathname === '/mermaid.html') {
      res.removeHeader('X-Frame-Options');
      res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    }
    if (url.pathname === '/manifest.webmanifest') {
      // The dashboard title also names the installed app. Fetch it with the operator session; anonymous requests keep the default.
      // Do not cache either variant: the title can change and this URL is shared by signed-in and anonymous clients.
      try {
        const manifest = JSON.parse(await readFile(path.join(assets, file[0]), 'utf8')); const title = await appName?.(req);
        if (typeof title === 'string' && title.length <= 60 && !/[\u0000-\u001f\u007f]/.test(title) && title.trim()) {
          manifest.name = title.trim(); manifest.short_name = title.trim();
        }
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
  return { handle, sandbox };
}

export const isSandboxFetch = (req, url) => req.method === 'GET' && (url.pathname === '/app-sandbox.html' || url.pathname.startsWith('/app-sandbox/'));
