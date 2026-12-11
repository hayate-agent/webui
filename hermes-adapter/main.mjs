import { createHermesMcpTools } from './mcp-config.mjs';
import { withMcpServerControls } from './mcp-server.mjs';
import { homedir } from 'node:os';
import path from 'node:path';
import { readFile, open, unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { HermesGateway, nativeAttach } from './gateway.mjs';
import { createHermesService } from './service.mjs';
import { enrollRelay, startHermesRelay } from './relay.mjs';
import { privateDirectory } from './state.mjs';
import { HermesRunsHttp, readNativeKey } from './runs-http.mjs';
import { createRunsService } from './runs-service.mjs';
import { createPlatformService } from './platform-service.mjs';
import { readPairingCode } from '../scripts/pairing-input.mjs';

/**
 * A freshly enabled native API only appears after the agent's own graceful gateway restart, which
 * happens after the connector service was installed. Wait for it with a read-only capability probe
 * instead of failing once: transport errors (gateway not listening yet) are retried with bounded
 * backoff; an HTTP refusal (wrong key, missing route) is a real configuration error and fails.
 * Nothing productive is sent before the probe succeeds, so retrying can never replay work.
 */
const abortable = (ms, signal) => new Promise((resolve, reject) => {
 if (signal?.aborted) { reject(signal.reason ?? Error('Aborted')); return; }
 const done = () => { clearTimeout(timer); reject(signal.reason ?? Error('Aborted')); };
 const timer = setTimeout(() => { signal?.removeEventListener('abort', done); resolve(); }, ms);
 signal?.addEventListener('abort', done, { once: true });
});
export async function waitForNativeApi(api, { signal, maxWaitMs = 2 * 60 * 60 * 1000, sleep = abortable, now = Date.now, log = message => console.log(message) } = {}) {
 const started = now(); let delay = 2000, announced = false;
 for (;;) {
  if (signal?.aborted) throw signal.reason ?? Error('Aborted');
  try { return await api.json('GET', '/v1/capabilities'); }
  catch (error) {
   if (error?.status !== undefined) throw error;
   if (signal?.aborted) throw signal.reason ?? Error('Aborted');
   if (now() - started >= maxWaitMs) throw Error('Native Hermes API did not become reachable; check that it is enabled and the gateway was restarted');
   if (!announced) { log('Waiting for the native Hermes API (enabled after the gateway restart)...'); announced = true; }
   await sleep(delay, signal); delay = Math.min(delay * 2, 30000);
  }
 }
}

export async function readConfig(file) {
 const config = JSON.parse(await readFile(file, 'utf8'));
 const keys = new Set(['endpoint', 'directory', 'roots', 'sharedSessions', 'executable', 'profile', 'startGateway', 'transport', 'nativeUrl', 'nativeKeyFile', 'allowInsecureNativeHost']);
 if (!config || Array.isArray(config) || typeof config !== 'object' || Object.keys(config).some(key => !keys.has(key))) throw Error('Invalid Hermes connector configuration');
 const url = new URL(config.endpoint);
 if (url.protocol !== 'https:' || url.origin !== config.endpoint || url.username || url.password) throw Error('Canonical HTTPS relay endpoint required');
 const runs = ['native-runs', 'gateway-plugin'].includes(config.transport);
 if (config.transport !== undefined && !['canonical', 'native-runs', 'gateway-plugin'].includes(config.transport)) throw Error('Unsupported Hermes transport');
 if (runs && (typeof config.nativeUrl !== 'string' || !path.isAbsolute(config.nativeKeyFile ?? '') || config.startGateway || config.executable || config.roots || config.allowInsecureNativeHost !== undefined && typeof config.allowInsecureNativeHost !== 'boolean')) throw Error('Invalid native runs configuration');
 if (!runs && (config.nativeUrl || config.nativeKeyFile || config.allowInsecureNativeHost)) throw Error('Native settings require explicit native-runs or gateway-plugin mode');
 if (!path.isAbsolute(config.directory ?? '') || !runs && (!Array.isArray(config.roots) || !config.roots.length || config.roots.some(root => typeof root !== 'string' || !path.isAbsolute(root)))
  || config.sharedSessions !== undefined && (!Array.isArray(config.sharedSessions) || config.sharedSessions.length > 200 || config.sharedSessions.some(id => typeof id !== 'string'))
  || config.profile !== undefined && (typeof config.profile !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(config.profile))
  || config.executable !== undefined && (typeof config.executable !== 'string' || !config.executable.length)
  || config.startGateway !== undefined && typeof config.startGateway !== 'boolean') throw Error('Invalid Hermes connector settings');
 return config;
}
export async function main(args = process.argv.slice(2), { signals = process } = {}) {
 const [command = 'start', configFile = path.join(homedir(), '.hermes', 'hayate-webui.json'), ...extra] = args;
 const codeStdin = command === 'pair' && extra.length === 1 && extra[0] === '--code-stdin';
 if (extra.length && !codeStdin || !['start', 'pair'].includes(command)) throw Error('Usage: hermes-adapter/main.mjs start|pair [absolute-config-file] [--code-stdin (pair only)]');
 const config = await readConfig(configFile); await privateDirectory(config.directory);
 const stateFile = path.join(config.directory, 'enrollment.json');
 if (command === 'pair') {
  if (codeStdin) {
   const code = await readPairingCode();
   await enrollRelay({ endpoint: config.endpoint, stateFile, code, name: config.profile ? `Hermes (${config.profile})` : 'Hermes' });
  } else {
   if (!process.stdin.isTTY) throw Error('Pairing requires an interactive terminal or explicit --code-stdin');
   const terminal = createInterface({ input: process.stdin, output: process.stdout });
   try { const code = (await terminal.question('Single-use dashboard invitation: ')).trim(); if (!code || code.length > 1024) throw Error('Invalid invitation'); await enrollRelay({ endpoint: config.endpoint, stateFile, code, name: config.profile ? `Hermes (${config.profile})` : 'Hermes' }); }
   finally { terminal.close(); }
  }
  console.log('Hermes host enrolled. Approve it in the central dashboard before use.'); return;
 }
 // Stop requests are honoured from the start: waiting for the native API can take long, and a
 // service stop during it must release connector.lock instead of leaving a stale lock behind.
 const startup = new AbortController(); const early = () => startup.abort(Error('Connector stopped during startup'));
 signals.once('SIGINT', early); signals.once('SIGTERM', early);
 const releaseEarly = () => { signals.off('SIGINT', early); signals.off('SIGTERM', early); };
 // One connector per state directory. A stale lock requires deliberate reconciliation, never takeover.
 const lockFile = path.join(config.directory, 'connector.lock'); let lock;
 try { lock = await open(lockFile, 'wx', 0o600); await lock.writeFile(String(process.pid)); }
 catch { releaseEarly(); throw Error('Hermes connector already owns this directory, or a stale lock needs reconciliation'); }
 let gateway, service, relay;
 const stop = async () => { await relay?.stop(); await service?.stop(); if (!service) await gateway?.stop(); await lock.close(); await unlink(lockFile).catch(() => {}); };
 try {
  if (['native-runs', 'gateway-plugin'].includes(config.transport)) {
   const api = new HermesRunsHttp({ url: config.nativeUrl, key: await readNativeKey(config.nativeKeyFile), allowInsecureHost: config.allowInsecureNativeHost });
   gateway = api;
   // A stop must also cut an in-flight probe (accepted but never answered), not wait for its timeout.
   const cut = () => { void api.stop(); }; startup.signal.addEventListener('abort', cut, { once: true });
   try {
    await waitForNativeApi(api, { signal: startup.signal });
    const createService = config.transport === 'gateway-plugin' ? createPlatformService : createRunsService;
    service = await createService({ api, ...config, mcpTools: createHermesMcpTools({ profile: config.profile }) });
   } finally { startup.signal.removeEventListener('abort', cut); }
  } else {
   gateway = new HermesGateway({ attach: nativeAttach(config) });
   service = await createHermesService({ gateway, ...config, mcpTools: createHermesMcpTools({ profile: config.profile }) });
   await gateway.start();
  }
  service = withMcpServerControls(service, config);
  relay = await startHermesRelay({ endpoint: config.endpoint, stateFile, service });
 } catch (error) { releaseEarly(); await stop(); if (startup.signal.aborted) return { stop: async () => {} }; throw error; }
 releaseEarly();
 if (startup.signal.aborted) { await stop(); return { stop: async () => {} }; }
 let closing = false;
 const shutdown = () => { if (!closing) { closing = true; void stop().then(() => { process.exitCode = 0; }); } };
 signals.once('SIGINT', shutdown); signals.once('SIGTERM', shutdown);
 console.log('Hermes connector started; native gateway remains the execution owner.');
 return { stop };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { console.error('Hermes connector failed. Check configuration, enrollment and local gateway; no work was resubmitted.'); process.exitCode = 1; });
