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
import { readPairingCode } from '../scripts/pairing-input.mjs';

export async function readConfig(file) {
 const config = JSON.parse(await readFile(file, 'utf8'));
 const keys = new Set(['endpoint', 'directory', 'roots', 'sharedSessions', 'executable', 'profile', 'startGateway', 'transport', 'nativeUrl', 'nativeKeyFile', 'allowInsecureNativeHost']);
 if (!config || Array.isArray(config) || typeof config !== 'object' || Object.keys(config).some(key => !keys.has(key))) throw Error('Invalid Hermes connector configuration');
 const url = new URL(config.endpoint);
 if (url.protocol !== 'https:' || url.origin !== config.endpoint || url.username || url.password) throw Error('Canonical HTTPS relay endpoint required');
 const runs = config.transport === 'native-runs';
 if (config.transport !== undefined && !['canonical', 'native-runs'].includes(config.transport)) throw Error('Unsupported Hermes transport');
 if (runs && (typeof config.nativeUrl !== 'string' || !path.isAbsolute(config.nativeKeyFile ?? '') || config.startGateway || config.executable || config.roots || config.allowInsecureNativeHost !== undefined && typeof config.allowInsecureNativeHost !== 'boolean')) throw Error('Invalid native runs configuration');
 if (!runs && (config.nativeUrl || config.nativeKeyFile || config.allowInsecureNativeHost)) throw Error('Native settings require explicit native-runs mode');
 if (!path.isAbsolute(config.directory ?? '') || !runs && (!Array.isArray(config.roots) || !config.roots.length || config.roots.some(root => typeof root !== 'string' || !path.isAbsolute(root)))
  || config.sharedSessions !== undefined && (!Array.isArray(config.sharedSessions) || config.sharedSessions.length > 200 || config.sharedSessions.some(id => typeof id !== 'string'))
  || config.profile !== undefined && (typeof config.profile !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(config.profile))
  || config.executable !== undefined && (typeof config.executable !== 'string' || !config.executable.length)
  || config.startGateway !== undefined && typeof config.startGateway !== 'boolean') throw Error('Invalid Hermes connector settings');
 return config;
}
export async function main(args = process.argv.slice(2)) {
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
 // One connector per state directory. A stale lock requires deliberate reconciliation, never takeover.
 const lockFile = path.join(config.directory, 'connector.lock'); let lock;
 try { lock = await open(lockFile, 'wx', 0o600); await lock.writeFile(String(process.pid)); }
 catch { throw Error('Hermes connector already owns this directory, or a stale lock needs reconciliation'); }
 let gateway, service, relay;
 const stop = async () => { await relay?.stop(); await service?.stop(); if (!service) await gateway?.stop(); await lock.close(); await unlink(lockFile).catch(() => {}); };
 try {
  if (config.transport === 'native-runs') {
   const api = new HermesRunsHttp({ url: config.nativeUrl, key: await readNativeKey(config.nativeKeyFile), allowInsecureHost: config.allowInsecureNativeHost });
   gateway = api;
   service = await createRunsService({ api, ...config });
  } else {
   gateway = new HermesGateway({ attach: nativeAttach(config) });
   service = await createHermesService({ gateway, ...config });
   await gateway.start();
  }
  relay = await startHermesRelay({ endpoint: config.endpoint, stateFile, service });
 } catch (error) { await stop(); throw error; }
 let closing = false;
 const shutdown = () => { if (!closing) { closing = true; void stop().then(() => { process.exitCode = 0; }); } };
 process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
 console.log('Hermes connector started; native gateway remains the execution owner.');
 return { stop };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { console.error('Hermes connector failed. Check configuration, enrollment and local gateway; no work was resubmitted.'); process.exitCode = 1; });
