import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lstat, readFile } from 'node:fs/promises';

/** Host-side native HTTP API. Never follows redirects, uses proxies or logs response bodies. */
export class HermesRunsHttp {
 constructor({ url, key, timeoutMs = 20000, allowInsecureHost = false }) {
  const base = new URL(url);
  if (base.username || base.password || base.search || base.hash || !/^\/p\/[A-Za-z0-9_-]{1,80}$/.test(base.pathname)
   || !['https:', 'http:'].includes(base.protocol) || base.protocol === 'http:' && base.hostname !== '127.0.0.1' && !allowInsecureHost
   || typeof key !== 'string' || key.length < 16 || /[\r\n]/.test(key)) throw Error('Explicit profile-scoped native endpoint and host credential required');
  this.base = base; this.key = key; this.timeoutMs = timeoutMs; this.active = new Set();
 }
 async json(method, route, body, extraHeaders = {}) {
  const response = await this.open(method, route, body, extraHeaders); let size = 0; const chunks = [];
  const deadline = setTimeout(() => response.destroy(Error('Native JSON response deadline exceeded')), this.timeoutMs);
  try {
   for await (const chunk of response) { size += chunk.length; if (size > 2 * 1024 * 1024) { response.destroy(); throw Error('Native response exceeds budget'); } chunks.push(chunk); }
   try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Error('Invalid native JSON'); }
  } finally { clearTimeout(deadline); }
 }
 open(method, route, body, extraHeaders = {}) {
  if (this.stopped || !/^\/(?:v1|api)\/[A-Za-z0-9_/?=&.-]+$/.test(route) || route.includes('..')) return Promise.reject(Error('Native API route refused'));
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
   const request = (this.base.protocol === 'https:' ? httpsRequest : httpRequest)({
    protocol: this.base.protocol, hostname: this.base.hostname, port: this.base.port,
    path: this.base.pathname + route, method,
    headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...extraHeaders },
   }, response => {
    if (response.statusCode < 200 || response.statusCode >= 300) {
     const status = response.statusCode; response.destroy(); reject(Object.assign(Error('Native request refused'), { status })); return;
    }
    resolve(response);
   });
   this.active.add(request); request.once('close', () => this.active.delete(request));
   request.setTimeout(this.timeoutMs, () => request.destroy(Error('Native request timed out; delivery may be unknown')));
   request.on('error', () => reject(Error('Native transport lost; delivery may be unknown')));
   if (data) request.write(data); request.end();
  });
 }
 async events(runId, onEvent, signal) {
  if (!/^run_[a-f0-9]{32}$/.test(runId)) throw Error('Invalid native run ID');
  const response = await this.open('GET', '/v1/runs/' + runId + '/events');
  const abort = () => response.destroy(); signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let buffer = '', terminal = false; const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
   for await (const bytes of response) {
    buffer += decoder.decode(bytes, { stream: true }).replace(/\r/g, '');
    if (Buffer.byteLength(buffer) > 262144) throw Error('Native event exceeds budget');
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
     const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
     const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
     if (!data) continue;
     const event = JSON.parse(data); await onEvent(event);
     if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.event)) { terminal = true; return; }
    }
   }
   if (!terminal && !signal?.aborted) throw Error('Native observation stream ended before terminal outcome');
  } finally { signal?.removeEventListener('abort', abort); response.destroy(); }
 }
 async stop() { this.stopped = true; for (const request of this.active) request.destroy(); this.active.clear(); this.key = ''; }
}

/** Read only a literal API_SERVER_KEY from the existing private host .env. No shell/evaluation. */
export async function readNativeKey(file) {
 const info = await lstat(file);
 if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 1048576) throw Error('Native credential file must be private and user-owned');
 const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(line => /^\s*(?:export\s+)?API_SERVER_KEY\s*=/.test(line));
 if (lines.length !== 1) throw Error('Exactly one literal native API key required');
 let value = lines[0].replace(/^\s*(?:export\s+)?API_SERVER_KEY\s*=\s*/, '').trim();
 if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
 if (!/^[A-Za-z0-9_.\/-]{16,512}$/.test(value) || /^(?:op|bw):/.test(value)) throw Error('Literal native key required; resolve credentials on the host');
 return value;
}
