import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPairingCode } from '../scripts/pairing-input.mjs';
import { serviceLabel, servicePlist, serviceUnit, main } from '../scripts/hermes-service.mjs';
test('agent pairing reads bounded secret from stdin without argv or files', async () => {
 assert.equal(await readPairingCode(Readable.from(['abc_', '123-\n'])), 'abc_123-');
 for (const value of ['', 'a\nb', 'x'.repeat(1025), '{code:secret}']) await assert.rejects(readPairingCode(Readable.from([value])), /Invalid invitation input/);
});
test('pairing terminal disables echo and accepts a submitted line without EOF', async () => {
 if (process.platform !== 'darwin' && process.platform !== 'linux') return;
 const module = fileURLToPath(new URL('../scripts/pairing-input.mjs', import.meta.url));
 const python = `import os,pty,subprocess,select,time,json,sys\nm,s=pty.openpty()\np=subprocess.Popen([sys.argv[1],'--input-type=module','-e',sys.argv[2]],stdin=s,stdout=s,stderr=s)\nos.close(s)\ndata=b''\nend=time.time()+5\nwhile b'Ready for invitation input' not in data and time.time()<end:\n if select.select([m],[],[],.2)[0]: data+=os.read(m,4096)\nassert b'Ready for invitation input' in data, data\nos.write(m,b'TEST_SECRET_PAIRING\\n')\nwhile p.poll() is None and time.time()<end:\n if select.select([m],[],[],.2)[0]:\n  try: data+=os.read(m,4096)\n  except OSError: break\np.wait(timeout=2)\nassert p.returncode==0,data\nassert b'TEST_SECRET_PAIRING' not in data,data\nprint('PTY_PAIRING_OK')`;
 const child = spawn('python3', ['-c', python, process.execPath, `import { readPairingCode } from ${JSON.stringify('file://' + module)}; const value=await readPairingCode(); if(value!=='TEST_SECRET_PAIRING')process.exit(1);`]);
 let out = '', err = ''; child.stdout.on('data', data => out += data); child.stderr.on('data', data => err += data);
 const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
 assert.equal(code, 0, err); assert.match(out, /PTY_PAIRING_OK/);
});
test('Hermes service identity is per private directory; definitions never restart native runtime or replay work', () => {
 assert.notEqual(serviceLabel('/profile/a'), serviceLabel('/profile/b'));
 const plist = servicePlist({ file: '/config/a & b.json', directory: '/state/a', node: '/node' });
 assert.match(plist, /a &amp; b\.json/); assert.match(plist, /KeepAlive<\/key><false/);
 assert.match(plist, /hermes-adapter\/main.mjs/); assert.doesNotMatch(plist, /gateway attach|API_SERVER_KEY/);
 const unit = serviceUnit({ file: '/config/a%$".json', node: '/node' });
 assert.match(unit, /Restart=no/); assert.match(unit, /UMask=0077/); assert.ok(unit.includes('%%$$\\"'));
});
test('service installation requires enrollment, creates exclusively, and bootstraps only connector', async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'hermes-setup-')); t.after(() => rm(home, { recursive: true, force: true }));
 const directory = path.join(home, 'state'); await mkdir(directory, { mode: 0o700 });
 const file = path.join(home, 'config.json');
 await writeFile(file, JSON.stringify({ endpoint: 'https://dash.example.org', directory, roots: [home] }));
 const calls = []; const execute = (...args) => { calls.push(args); return ''; };
 await assert.rejects(main('install', file, { home, platform: 'darwin', execute })); assert.equal(calls.length, 0);
 await writeFile(path.join(directory, 'enrollment.json'), JSON.stringify({ protocol: 1, endpoint: 'https://dash.example.org', expiresAt: Date.now() + 10000 }), { mode: 0o600 });
 await main('install', file, { home, platform: 'darwin', execute });
 assert.deepEqual(calls[0].slice(0, 1), ['/bin/launchctl']); assert.equal(calls[0][1][0], 'bootstrap');
 const plist = path.join(home, 'Library/LaunchAgents', serviceLabel(directory) + '.plist'); assert.equal((await stat(plist)).mode & 0o777, 0o600);
 await assert.rejects(main('install', file, { home, platform: 'darwin', execute }), /EEXIST/); assert.equal(calls.length, 1);
 await main('install', file, { home, platform: 'linux', execute });
 assert.equal(calls.at(-1)[0], 'systemctl'); assert.ok(calls.at(-1)[1].includes('--now'));
 await assert.rejects(main('status', file, { home, platform: 'linux', execute: () => 'ActiveState=inactive\nSubState=dead\n' }), /not running/);
 await assert.rejects(main('status', file, { home, platform: 'darwin', execute: () => ' state = exited\n last exit code = 1\n' }), /not running/);
 await main('status', file, { home, platform: 'darwin', execute: () => ' state = running\n pid = 123\n private_token = hidden\n' });
});
