import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, configEnvironment } from '../pi-adapter/config.mjs';
import { servicePlist, serviceUnit } from '../scripts/webui-service.mjs';
test('service config is strict, absolute and maps to stable local ports', async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'webui-config-')); const file = path.join(dir, 'config.json');
 const valid = { version: 1, hayateUrl: 'http://127.0.0.1:9999', roots: [dir], defaultCwd: dir, piExecutable: '/opt/homebrew/bin/pi' };
 try {
  await writeFile(file, JSON.stringify(valid)); const config = await loadConfig(file);
  assert.equal(config.localBrowser, true);
  const paired = { ...valid, port: 3210, relay: { endpoint: 'https://central.example', stateFile: path.join(dir, 'relay.json') } };
  await writeFile(file, JSON.stringify(paired));
  assert.equal((await loadConfig(file)).localBrowser, true);
  await writeFile(file, JSON.stringify({ ...paired, localBrowser: false }));
  assert.equal((await loadConfig(file)).localBrowser, false);
  assert.equal(config.port, 3210); assert.equal(config.adapterPort, 3211);
  assert.equal(configEnvironment(config).PI_WEBUI_PORT, '3211');
  assert.equal(configEnvironment(config).PI_WEBUI_DEFAULT_CWD, dir);
  await writeFile(file, JSON.stringify({ ...valid, speech: { local: true, python: '/opt/speech/bin/python', directory: '/tmp/speech', allowedOrigins: ['http://127.0.0.1:8000'] } }));
  const speechEnv = configEnvironment(await loadConfig(file));
  assert.equal(speechEnv.HAYATE_SPEECH_LOCAL, '1'); assert.equal(speechEnv.HAYATE_SPEECH_PYTHON, '/opt/speech/bin/python');
  assert.equal(speechEnv.HAYATE_SPEECH_DIR, '/tmp/speech'); assert.equal(speechEnv.HAYATE_SPEECH_ALLOWED_ORIGINS, 'http://127.0.0.1:8000');
  for (const patch of [{ localBrowser: 'false' }, { localBrowser: false }, { speech: { local: 'yes' } }, { speech: { python: 'python3' } }, { speech: { directory: 'relative' } }, { speech: { allowedOrigins: ['http://127.0.0.1:8000/path'] } }, { speech: { secret: 'not-allowed' } }, { roots: [] }, { roots: ['relative'] }, { port: 0 }, { unknown: true }, { piExecutable: 'pi' }, { defaultCwd: 'relative' }, { hayateUrl: Object.assign(new URL('https://localhost'), { username: 'fixture-user' }).href }]) {
   await writeFile(file, JSON.stringify({ ...valid, ...patch })); await assert.rejects(loadConfig(file));
  }
 } finally { await rm(dir, { recursive: true, force: true }); }
});
test('launchd definition uses direct argv, escapes XML, keeps service alive and directs private logs', () => {
 const plist = servicePlist({ config: '/tmp/a & b/config.json', logs: '/tmp/logs', node: '/node with space/bin/node' });
 assert.ok(plist.includes('<string>/node with space/bin/node</string>'));
 assert.ok(plist.includes('/tmp/a &amp; b/config.json'));
 assert.ok(plist.includes('<key>KeepAlive</key><true/>'));
 assert.ok(plist.includes('<key>AbandonProcessGroup</key><true/>'));
 assert.match(serviceUnit({ config: '/tmp/config.json' }), /^KillMode=process$/m);
 assert.ok(!plist.includes('/bin/sh'));
 assert.ok(plist.includes('/tmp/logs/stderr.log'));
});
