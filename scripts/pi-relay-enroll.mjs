import readline from 'node:readline/promises';
import { loadConfig } from '../pi-adapter/config.mjs';
import { enrollRelay } from '../pi-adapter/relay-client.mjs';
import { readPairingCode } from './pairing-input.mjs';
const extra = process.argv.slice(3);
const codeStdin = extra.length === 1 && extra[0] === '--code-stdin';
if (extra.length && !codeStdin) throw Error('Usage: pi-relay-enroll.mjs [config-file] [--code-stdin]');
const config = await loadConfig(process.argv[2]);
if (!config.relay) throw Error('Configure relay.endpoint and relay.stateFile in ~/.pi/webui.json first');
if (!codeStdin && !process.stdin.isTTY) throw Error('Use an interactive terminal or explicit --code-stdin for pairing');
const terminal = codeStdin ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
try {
 const code = codeStdin ? await readPairingCode() : await terminal.question('Single-use invitation from central Dashboard → Agents → outbound connection: ');
 const result = await enrollRelay({ ...config.relay, code: code.trim(), name: 'Local PI' });
 console.log(`Enrolled ${result.id}. Approve this connection in the central dashboard, then restart the user service.`);
} finally { terminal?.close(); }
