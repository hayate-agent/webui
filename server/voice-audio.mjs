import { request } from 'node:https';
import { readFileSync } from 'node:fs';

export const MAX_PCM = 70 * 32000;
export const VOICE_PATH = '/api/webui/voice/v1';
const base = '/v1/audio/';

export function voiceFromEnvironment(env = process.env) {
  if (!env.HAYATE_VOICE_ORIGIN) return;
  const url = new URL(env.HAYATE_VOICE_ORIGIN);
  if (url.protocol !== 'https:' || url.origin !== env.HAYATE_VOICE_ORIGIN || !env.HAYATE_VOICE_TLS_NAME || !env.HAYATE_VOICE_TLS_DIR) throw Error('Invalid fixed Voice worker configuration');
  const credential = name => readFileSync(`${env.HAYATE_VOICE_TLS_DIR}/${name}`);
  return voiceWorker(url, { servername: env.HAYATE_VOICE_TLS_NAME, ca: credential('ca.crt'), cert: credential('tls.crt'), key: credential('tls.key') });
}

export function voiceWorker(url, tls, connect = request) {
  return {
    listen({ signal, onFinal, onError }) {
      let final, buffer = '', done = false;
      const upstream = connect(new URL(base + 'transcriptions/live', url), { ...tls, agent: false, signal, method: 'POST', headers: { 'content-type': 'application/octet-stream' } }, response => {
        if (response.statusCode !== 200 || !/^text\/event-stream\b/i.test(response.headers['content-type'] ?? '')) { response.destroy(); return onError(); }
        response.setEncoding('utf8');
        response.on('error', onError);
        response.on('data', chunk => {
          if (done) return;
          buffer += chunk;
          if (buffer.length > 32768) { done = true; return onError(); }
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            if (!event.startsWith('data: ')) continue;
            const data = event.slice(6);
            if (data === '[DONE]') { done = true; if (typeof final === 'string') onFinal(final); else onError(); return; }
            try {
              const item = JSON.parse(data);
              if (item.type === 'error') throw Error();
              if (item.type === 'transcript.text.done') {
                if (final !== undefined || typeof item.text !== 'string' || item.text.length > 2000) throw Error();
                final = item.text;
              }
            } catch { done = true; onError(); return; }
          }
        });
        response.on('end', () => { if (!done) onError(); });
      });
      upstream.on('error', onError);
      upstream.flushHeaders();
      return { write: pcm => { if (upstream.writableLength > 16384) throw Error('Voice microphone backpressure'); upstream.write(pcm); }, end: () => upstream.end() };
    },
    async *speak(text, signal) {
      const body = JSON.stringify({ text });
      const response = await new Promise((resolve, reject) => {
        const upstream = connect(new URL(base + 'speech/voice-brief', url), { ...tls, agent: false, signal, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, resolve);
        upstream.on('error', reject); upstream.end(body);
      });
      if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/octet-stream') { response.destroy(); throw Error('Voice output unavailable'); }
      let tail = Buffer.alloc(0), total = 0;
      for await (const chunk of response) {
        const bytes = Buffer.concat([tail, chunk]); total += chunk.length;
        if (total > 15 * 48000) throw Error('Voice output exceeded time limit');
        const limit = bytes.length - bytes.length % 2;
        for (let offset = 0; offset < limit; offset += 4096) yield bytes.subarray(offset, Math.min(offset + 4096, limit));
        tail = bytes.subarray(limit);
      }
      if (!total || tail.length) throw Error('Invalid Voice output');
    },
  };
}
