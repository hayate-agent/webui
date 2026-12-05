// Optional, installation-scoped dictation service. Never sends a chat message.
import { readFile, mkdir, writeFile, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const SPEECH_PREFIX = '/api/webui/speech/v1';
export const MAX_AUDIO = 20 * 1024 * 1024;
export const LOCAL_MODELS = ['base', 'small'];
const defaults = { revision: 0, enabled: false, provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', language: '', apiKey: '' };
const fail = (status, message) => Object.assign(Error(message), { status });
const blocked = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]]) blocked.addSubnet(ip, bits, 'ipv6');

export function speechFromEnvironment(env = process.env) {
  return { directory: env.HAYATE_SPEECH_DIR ?? path.join(homedir(), '.local/state/hayate-webui/speech'),
    allowedOrigins: (env.HAYATE_SPEECH_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean),
    local: env.HAYATE_SPEECH_LOCAL === '1', python: env.HAYATE_SPEECH_PYTHON ?? 'python3' };
}

export async function readLimited(stream, max) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) { size += chunk.length; if (size > max) throw fail(413, 'Audio or response exceeds the size limit'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}

// Native requests allow pinning the checked DNS result; redirects are never followed.
export async function boundedRequest(url, { method = 'GET', headers = {}, body, signal, ca, servername, address, timeout = 10000, max = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method, headers, ca, servername, signal,
      ...(address ? { lookup: (_host, _opts, done) => done(null, [{ address: address.address, family: address.family }]) } : {}) }, res => {
      readLimited(res, max).then(bytes => resolve({ status: res.statusCode, bytes }), reject);
    });
    const timer = setTimeout(() => req.destroy(fail(504, 'Speech request timed out')), timeout);
    req.once('close', () => clearTimeout(timer)); req.once('error', reject); req.end(body);
  });
}

export async function providerTarget(config, allowedOrigins, resolve = lookup) {
  let url; try { url = new URL(config.baseUrl); } catch { throw fail(400, 'Enter a valid provider base URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw fail(400, 'Provider URL must not contain credentials, query or fragment');
  const allowed = allowedOrigins.includes(url.origin);
  if (url.protocol !== 'https:' && !allowed) throw fail(400, 'HTTP provider requires HAYATE_SPEECH_ALLOWED_ORIGINS');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // Metadata addresses are never permitted, including via an allowlisted hostname.
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await resolve(hostname, { all: true });
  if (!addresses.length) throw fail(400, 'Provider hostname has no address');
  for (const entry of addresses) {
    const ip = entry.address.toLowerCase();
    if (ip.startsWith('::ffff:') || ip.startsWith('169.254.') || ip === '100.100.100.200' || ip.startsWith('fe80:')) throw fail(400, 'Metadata/link-local provider targets are forbidden');
    if (!allowed && blocked.check(ip, entry.family === 6 ? 'ipv6' : 'ipv4')) throw fail(400, 'Private provider requires HAYATE_SPEECH_ALLOWED_ORIGINS');
  }
  url.pathname = url.pathname.replace(/\/$/, '') + (config.provider === 'whispercpp' ? '/inference' : '/audio/transcriptions');
  return { url, address: addresses[0] };
}

function clean(raw, previous) {
  if (!raw || typeof raw !== 'object' || raw.revision !== previous.revision) throw fail(409, 'Settings changed; reopen Speech input');
  if (typeof raw.enabled !== 'boolean' || !['openai', 'whispercpp', 'local'].includes(raw.provider)) throw fail(400, 'Invalid speech settings');
  const value = { revision: previous.revision + 1, enabled: raw.enabled, provider: raw.provider };
  for (const [key, limit] of [['baseUrl', 2000], ['model', 200], ['language', 10]]) {
    if (typeof raw[key] !== 'string' || raw[key].length > limit || /[\u0000-\u001f\u007f]/.test(raw[key])) throw fail(400, `Invalid ${key}`);
    value[key] = raw[key].trim();
  }
  if (value.language && !/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(value.language)) throw fail(400, 'Invalid language code');
  if (value.provider === 'local' && !LOCAL_MODELS.includes(value.model)) throw fail(400, 'Choose base or small for local speech');
  if (value.enabled && !value.model) throw fail(400, 'Choose a transcription model');
  if (raw.apiKey !== undefined && (typeof raw.apiKey !== 'string' || raw.apiKey.length > 4096 || /[\u0000-\u0020\u007f]/.test(raw.apiKey))) throw fail(400, 'Invalid API key');
  value.apiKey = raw.removeKey === true ? '' : raw.apiKey || previous.apiKey;
  return value;
}

export function createSpeechService(options = speechFromEnvironment()) {
  const { directory, allowedOrigins = [], local = false, python = 'python3' } = options;
  const configFile = path.join(directory, 'settings.json');
  let config, loading, saving = false, active = 0, job, download, stopped = false;
  const controllers = new Set(), children = new Set();
  const load = async () => {
    if (!config) {
      loading ??= (async () => {
        try { config = { ...defaults, ...JSON.parse(await readFile(configFile, 'utf8')) }; }
        catch (error) { if (error.code !== 'ENOENT') throw fail(503, 'Speech settings cannot be read'); config = { ...defaults }; }
      })().finally(() => { loading = undefined; });
      await loading;
    }
    return config;
  };
  const installed = async model => !!(await stat(path.join(directory, 'models', model, '.ready')).catch(() => undefined));
  const projection = async () => {
    const c = await load(); const { apiKey, ...publicConfig } = c;
    return { ...publicConfig, apiKeyConfigured: !!apiKey, localAvailable: local, maxBytes: MAX_AUDIO, maxSeconds: 180,
      models: await Promise.all(LOCAL_MODELS.map(async id => ({ id, installed: await installed(id) }))), job };
  };
  const worker = (action, model, input, signal, language = '') => new Promise((resolve, reject) => {
    const child = spawn(python, [fileURLToPath(new URL('./speech-worker.py', import.meta.url)), action, path.join(directory, 'models'), model, ...(input ? [input, language] : [])],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1' } });
    children.add(child); let output = '', done = false;
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(kill, action === 'download' ? 30 * 60 * 1000 : 120000);
    signal?.addEventListener('abort', kill, { once: true }); if (signal?.aborted) kill();
    child.stdout.on('data', data => { output += data; if (output.length > 1024 * 1024) kill(); });
    // Never log provider/audio/transcript contents or native tracebacks to the HTTP caller.
    child.stderr.on('data', () => {});
    const finish = error => {
      if (done) return; done = true; clearTimeout(timer); children.delete(child); signal?.removeEventListener('abort', kill);
      if (error) reject(error); else { try { resolve(JSON.parse(output)); } catch { reject(fail(502, 'Local speech returned an invalid response')); } }
    };
    child.once('error', () => finish(fail(503, 'Local speech runtime missing; see docs/SPEECH.md')));
    child.once('close', code => finish(code === 0 ? undefined : fail(502, 'Local speech failed or timed out; check runtime, model and resources')));
  });
  return {
    async handle(req, res, url, authorize) {
      const json = (status, value) => { if (!req.complete) req.resume(); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      try {
        if (stopped) throw fail(503, 'Speech service stopping');
        await authorize();
        const route = url.pathname.slice(SPEECH_PREFIX.length);
        if (req.method === 'GET' && route === '/settings') return json(200, await projection());
        if (req.method === 'POST' && route === '/settings') {
          if (saving) throw fail(409, 'Speech settings are being saved');
          saving = true;
          try {
            let raw; try { raw = JSON.parse((await readLimited(req, 16384)).toString()); } catch (error) { throw error.status ? error : fail(400, 'Invalid settings JSON'); }
            await authorize(); const next = clean(raw, await load());
            if (next.provider === 'local') { if (!local) throw fail(409, 'Local runtime not enabled; see docs/SPEECH.md'); }
            else await providerTarget(next, allowedOrigins);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const temporary = configFile + '.tmp';
            await writeFile(temporary, JSON.stringify(next) + '\n', { mode: 0o600 }); await rename(temporary, configFile); config = next;
            return json(200, await projection());
          } finally { saving = false; }
        }
        if (req.method === 'POST' && route === '/models/download') {
          const bytes = await readLimited(req, 1024); let model;
          try { model = JSON.parse(bytes.toString()).model; } catch { throw fail(400, 'Invalid model request'); }
          if (!local || !LOCAL_MODELS.includes(model)) throw fail(400, 'Local model unavailable');
          if (download || active) throw fail(429, 'Speech service busy');
          const controller = new AbortController(); download = controller; controllers.add(controller);
          try { await mkdir(directory, { recursive: true, mode: 0o700 }); }
          catch (error) { if (download === controller) download = undefined; controllers.delete(controller); throw error; }
          const current = job = { id: randomUUID(), model, state: 'downloading', startedAt: Date.now() };
          void worker('download', model, undefined, controller.signal).then(() => { current.state = 'ready'; }, () => { current.state = controller.signal.aborted ? 'cancelled' : 'failed'; })
            .finally(() => { if (download === controller) download = undefined; controllers.delete(controller); });
          return json(202, { job: current });
        }
        if (req.method === 'POST' && route === '/models/cancel') { download?.abort(); return json(200, { ok: true }); }
        if (req.method === 'POST' && route === '/transcriptions') {
          const c = { ...await load() };
          if (!c.enabled) throw fail(409, 'Speech input is disabled');
          if (active >= 2 || download) throw fail(429, 'Speech service busy');
          const type = String(req.headers['content-type'] ?? '').split(';')[0];
          const extension = { 'audio/wav': 'wav', 'audio/webm': 'webm', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg' }[type];
          if (!extension) throw fail(415, 'Unsupported recording format');
          if (Number(req.headers['content-length'] ?? 0) > MAX_AUDIO) throw fail(413, 'Recording too large');
          active++;
          const controller = new AbortController(); controllers.add(controller);
          const cancel = () => { if (!res.writableEnded) controller.abort(); }; res.once('close', cancel);
          let temporary;
          try {
            const bytes = await readLimited(req, MAX_AUDIO); if (bytes.length < 16) throw fail(400, 'Recording is empty');
            await authorize(); let result;
            if (c.provider === 'local') {
              if (!local || !await installed(c.model)) throw fail(409, 'Download the local model in Speech input settings first');
              temporary = path.join(directory, `audio-${randomUUID()}.${extension}`);
              await writeFile(temporary, bytes, { mode: 0o600 });
              result = await worker('transcribe', c.model, temporary, controller.signal, c.language);
            } else {
              const { url: target, address } = await providerTarget(c, allowedOrigins);
              const form = new FormData(); form.append('file', new Blob([bytes], { type }), `recording.${extension}`);
              if (c.provider === 'openai') form.append('model', c.model);
              if (c.language) form.append('language', c.language);
              if (c.provider === 'whispercpp') form.append('response_format', 'json');
              const encoded = new Request('http://localhost', { method: 'POST', body: form });
              const body = Buffer.from(await encoded.arrayBuffer());
              const response = await boundedRequest(target, { method: 'POST', address, signal: controller.signal, timeout: 120000, body,
                headers: { 'content-type': encoded.headers.get('content-type'), 'content-length': body.length, ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) } });
              if (response.status < 200 || response.status >= 300) throw fail(502, `Speech provider refused transcription (HTTP ${response.status}); not automatically retried`);
              try { result = JSON.parse(response.bytes.toString()); } catch { throw fail(502, 'Provider returned invalid JSON'); }
            }
            if (typeof result.text !== 'string' || result.text.length > 200000) throw fail(502, 'Provider returned invalid transcription');
            return json(200, { text: result.text.trim() });
          } finally { active--; controllers.delete(controller); res.removeListener('close', cancel); if (temporary) await rm(temporary, { force: true }); }
        }
        throw fail(404, 'Speech route not found');
      } catch (error) { if (!res.destroyed) json(error.status ?? 502, { error: error.status ? error.message : 'Speech service unavailable; no request automatically retried' }); }
    },
    stop() { stopped = true; for (const controller of controllers) controller.abort(); for (const child of children) child.kill('SIGKILL'); },
  };
}
