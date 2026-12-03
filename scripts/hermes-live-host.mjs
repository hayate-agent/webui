// Temporary acceptance host process, not a launchd installer or production enrollment.
// Bundle to CJS for transfer; all host credentials stay on the selected Mac Mini.
import path from 'node:path';
import { homedir } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { HermesRunsHttp, readNativeKey } from '../hermes-adapter/runs-http.mjs';
import { createRunsService } from '../hermes-adapter/runs-service.mjs';
import { startHermesRelay, enrollRelay } from '../hermes-adapter/relay.mjs';
import { privateDirectory, privateRead } from '../hermes-adapter/state.mjs';

async function main() {
 const [directory, port, id, token] = process.argv.slice(2);
 if (!path.isAbsolute(directory ?? '') || !/^\d{4,5}$/.test(port ?? '')) throw Error('Explicit temporary acceptance directory required');
 await privateDirectory(directory);
 const api = new HermesRunsHttp({ url: 'http://192.168.1.50:8642/p/kalliope-7-3', allowInsecureHost: true,
  key: await readNativeKey(path.join(homedir(), '.hermes/profiles/kalliope-7-3/.env')) });
 const service = await createRunsService({ api, directory, nativeUrl: 'http://192.168.1.50:8642/p/kalliope-7-3' });
 const endpoint = 'https://localhost:' + port, stateFile = path.join(directory, 'enrollment.json');
 if (!token) await enrollRelay({ endpoint, stateFile, code: id, name: 'Isolated kalliope acceptance' });
 else {
  try { await writeFile(stateFile, JSON.stringify({ endpoint, id, token, expiresAt: Date.now() + 1800000, capabilities: ['projects','streams','messages','activity'] }), { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; const prior = await privateRead(stateFile); if (prior.endpoint !== endpoint || prior.id !== id || prior.token !== token) throw Error('Acceptance enrollment identity mismatch'); }
 }
 const relay = await startHermesRelay({ endpoint, stateFile, service });
 let closing = false;
 async function stop() { if (closing) return; closing = true; await relay.stop(); await service.stop(); console.log('HOST_STOPPED'); }
 process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop());
 process.stdin.resume(); process.stdin.on('data', () => void stop()); process.stdin.on('end', () => void stop());
 console.log('HOST_READY');
}
main().catch(() => { console.error('HOST_FAILED'); process.exitCode = 1; });
