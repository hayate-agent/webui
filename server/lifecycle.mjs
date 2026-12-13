import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export async function readListenerTLS(origin) {
  return new URL(origin).protocol === 'https:' ? {
    key: await readFile(process.env.HAYATE_TLS_KEY_FILE), cert: await readFile(process.env.HAYATE_TLS_CERT_FILE),
  } : undefined;
}

export function bindListenerLifecycle(dashboard, tls, { beforeStop, afterStop } = {}) {
  let stopping, refreshing;
  const digest = value => createHash('sha256').update(value.key).update(value.cert).digest('hex');
  let tlsDigest = tls ? digest(tls) : undefined;
  const timer = tls ? setInterval(() => {
    if (stopping || refreshing) return;
    refreshing = (async () => {
      const value = { key: await readFile(process.env.HAYATE_TLS_KEY_FILE), cert: await readFile(process.env.HAYATE_TLS_CERT_FILE) };
      const next = digest(value); if (next !== tlsDigest && !stopping) { dashboard.reloadTLS(value); tlsDigest = next; }
    })().catch(() => console.error('Dashboard TLS reload failed; retaining existing listener')).finally(() => { refreshing = undefined; });
  }, 30000) : undefined;
  timer?.unref();
  const stop = () => { if (stopping) return; clearInterval(timer); stopping = (async () => { await refreshing; await beforeStop?.(); await dashboard.stop(); await afterStop?.(); process.exitCode = 0; })(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
