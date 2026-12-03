import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readConfig } from '../hermes-adapter/main.mjs';
import { privateRead } from '../hermes-adapter/state.mjs';
const entry = fileURLToPath(new URL('../hermes-adapter/main.mjs', import.meta.url));
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export const serviceLabel = directory => 'net.hayate.hermes-' + createHash('sha256').update(directory).digest('hex').slice(0, 16);
export function servicePlist({ file, directory, node = process.execPath }) {
 const label = serviceLabel(directory);
 return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[node, entry, 'start', file].map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path.dirname(node))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
<key>StandardOutPath</key><string>${xml(path.join(directory, 'connector.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(directory, 'connector.stderr.log'))}</string>
</dict></plist>\n`;
}
export function serviceUnit({ file, node = process.execPath }) {
 const quote = value => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', () => '$$').replaceAll('\n', '\\n').replaceAll('\r', '\\r') + '"';
 return `[Unit]\nDescription=Hayate Hermes outbound connector\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${[node, entry, 'start', file].map(quote).join(' ')}\nRestart=no\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
}
function run(command, args) {
 const result = spawnSync(command, args, { encoding: 'utf8' });
 if (result.status !== 0) throw Error('Hermes user service operation failed; inspect user service status without exposing credentials');
 return result.stdout;
}
export async function main(action, file, { home = homedir(), platform = process.platform, execute = run } = {}) {
 if (!['install', 'status', 'start', 'stop', 'uninstall'].includes(action) || !path.isAbsolute(file ?? '')) throw Error('Usage: hermes-service.mjs install|status|start|stop|uninstall /absolute/config.json');
 const config = await readConfig(file);
 const label = serviceLabel(config.directory);
 if (['install', 'start'].includes(action)) {
  const state = await privateRead(path.join(config.directory, 'enrollment.json'));
  if (state.endpoint !== config.endpoint || state.protocol !== 1 || state.expiresAt <= Date.now()) throw Error('Valid existing enrollment required');
 }
 if (platform === 'darwin') {
  const domain = `gui/${process.getuid()}`, target = `${domain}/${label}`;
  const plist = path.join(home, 'Library/LaunchAgents', `${label}.plist`);
  if (action === 'install') {
   await mkdir(path.dirname(plist), { recursive: true });
   await writeFile(plist, servicePlist({ file, directory: config.directory }), { flag: 'wx', mode: 0o600 });
   execute('/bin/launchctl', ['bootstrap', domain, plist]);
  } else if (action === 'start') execute('/bin/launchctl', ['bootstrap', domain, plist]);
  else if (action === 'status') {
   const fields = execute('/bin/launchctl', ['print', target]).split('\n').filter(line => /^\s*(state|pid|runs|last exit code) = /.test(line));
   console.log(fields.join('\n'));
   if (!fields.some(line => /^\s*state = running\s*$/.test(line))) throw Error('Hermes connector is not running');
  }
  else { execute('/bin/launchctl', ['bootout', domain, plist]); if (action === 'uninstall') await unlink(plist); }
 } else if (platform === 'linux') {
  const name = `${label}.service`, unit = path.join(home, '.config/systemd/user', name);
  if (action === 'install') {
   await mkdir(path.dirname(unit), { recursive: true, mode: 0o700 });
   await writeFile(unit, serviceUnit({ file }), { flag: 'wx', mode: 0o600 });
   execute('systemctl', ['--user', 'daemon-reload']); execute('systemctl', ['--user', 'enable', '--now', name]);
  } else if (action === 'uninstall') {
   execute('systemctl', ['--user', 'disable', '--now', name]); await unlink(unit); execute('systemctl', ['--user', 'daemon-reload']);
  } else if (action === 'status') {
   const status = execute('systemctl', ['--user', 'show', name, '--property=ActiveState,SubState,MainPID,Result']);
   console.log(status);
   if (!/^ActiveState=active$/m.test(status) || !/^SubState=running$/m.test(status)) throw Error('Hermes connector is not running');
  }
  else execute('systemctl', ['--user', action, name]);
 } else throw Error('Use an existing persistent process manager on this host; managed Hermes services support macOS/Linux');
 if (action !== 'status') console.log(`Hermes connector user service: ${action}. Native Hermes was not restarted. After connector failure inspect state/lock before restarting; no automatic recovery or prompt replay.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2], process.argv[3]).catch(() => { console.error('Hermes user service setup failed. Inspect configuration/enrollment and user service status; no registration was retried.'); process.exitCode = 1; });
