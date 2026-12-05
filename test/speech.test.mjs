import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboard } from '../server/server.mjs';
import { providerTarget, MAX_AUDIO } from '../server/speech.mjs';

const prefix = '/api/webui/speech/v1';
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; }
async function fixture(t, local = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'speech-test-'));
  let authenticated = true, required = true, providerStatus = 200, providerCalls = [];
  const provider = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    providerCalls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(providerStatus, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: 'Guten Morgen!' }));
  });
  const providerOrigin = await listen(provider);
  const backend = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ authenticated, required })); });
  const upstream = await listen(backend);
  const reserve = createServer(), origin = await listen(reserve); await new Promise(r => reserve.close(r));
  const speech = { directory, allowedOrigins: [providerOrigin], local, python: '/bin/sleep' };
  let dashboard = await createDashboard({ origin, upstream, speech });
  t.after(async () => { await dashboard.stop(); for (const server of [provider, backend]) { server.closeAllConnections(); await new Promise(r => server.close(r)); } await rm(directory, { recursive: true, force: true }); });
  const call = (route, body, headers = {}, method = body === undefined ? 'GET' : 'POST') => fetch(origin + prefix + route, { method, headers: { Connection: 'close', Origin: origin, 'X-Hayate-WebUI': '1', ...(typeof body === 'string' ? { 'content-type': 'application/json' } : {}), ...headers }, body });
  const settings = { revision: 0, enabled: true, provider: 'openai', baseUrl: providerOrigin + '/v1', model: 'test-model', language: 'de', apiKey: 'secret-test-speech-key' };
  return { directory, call, settings, origin, providerCalls,
    auth(value) { authenticated = value; }, required(value) { required = value; }, providerStatus(value) { providerStatus = value; },
    async restart() { await dashboard.stop(); dashboard = await createDashboard({ origin, upstream, speech }); } };
}

test('speech settings persist, keys are write-only, transcription does not carry browser credentials', async t => {
  const f = await fixture(t);
  const saved = await f.call('/settings', JSON.stringify(f.settings)); assert.equal(saved.status, 200);
  const projected = await saved.json(); assert.equal(projected.apiKey, undefined); assert.equal(projected.apiKeyConfigured, true);
  assert.equal((await stat(path.join(f.directory, 'settings.json'))).mode & 0o777, 0o600);
  assert.match(await readFile(path.join(f.directory, 'settings.json'), 'utf8'), /secret-test-speech-key/);
  await f.restart();
  const persisted = await (await f.call('/settings')).json(); assert.equal(persisted.model, 'test-model'); assert.equal(persisted.revision, 1);
  const response = await f.call('/transcriptions', Buffer.from('fake-browser-audio-data'), { 'content-type': 'audio/webm;codecs=opus', Cookie: 'backend-secret=must-not-leak' });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { text: 'Guten Morgen!' });
  assert.equal(f.providerCalls.length, 1); const seen = f.providerCalls[0];
  assert.equal(seen.url, '/v1/audio/transcriptions'); assert.equal(seen.headers.cookie, undefined); assert.equal(seen.headers.origin, undefined);
  assert.equal(seen.headers.authorization, 'Bearer secret-test-speech-key'); assert.match(seen.body, /test-model/); assert.match(seen.body, /fake-browser-audio-data/);
});

test('legacy language and prompt never constrain transcription; model and provider remain switchable', async t => {
  const f = await fixture(t);
  // Simulate settings from a previous installation, before this migration.
  await writeFile(path.join(f.directory, 'settings.json'), JSON.stringify({ ...f.settings, prompt: 'Only German' }));
  await f.restart();
  const settings = await (await f.call('/settings')).json();
  assert.equal(settings.language, ''); assert.equal(settings.prompt, '');
  for (const provider of ['openai', 'whispercpp']) {
    const current = await (await f.call('/settings')).json();
    const saved = await f.call('/settings', JSON.stringify({ ...f.settings, revision: current.revision, provider, model: 'another-model', prompt: 'Only English' }));
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).language, '');
    assert.equal((await f.call('/transcriptions', Buffer.from('fake-browser-audio-data'), { 'content-type': 'audio/wav' })).status, 200);
    const seen = f.providerCalls.at(-1);
    assert.doesNotMatch(seen.body, /name="(?:language|prompt)"/);
    assert.equal(seen.url, provider === 'openai' ? '/v1/audio/transcriptions' : '/v1/inference');
    if (provider === 'openai') assert.match(seen.body, /another-model/);
  }
  const { language, ...withoutLanguage } = f.settings;
  assert.equal((await f.call('/settings', JSON.stringify({ ...withoutLanguage, revision: 2 }))).status, 200);
});

test('speech authentication, CSRF, config revision and input limits fail closed', async t => {
  const f = await fixture(t);
  f.auth(false); assert.equal((await f.call('/settings')).status, 401);
  assert.equal((await f.call('/models/download', '{}')).status, 401);
  f.auth(true);
  assert.equal((await f.call('/settings', JSON.stringify(f.settings), { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.call('/settings', JSON.stringify(f.settings))).status, 200);
  assert.equal((await f.call('/settings', JSON.stringify(f.settings))).status, 409);
  assert.equal((await f.call('/transcriptions', Buffer.from('not audio'), { 'content-type': 'text/plain' })).status, 415);
  const oversized = await new Promise((resolve, reject) => {
    const req = request(f.origin + prefix + '/transcriptions', { method: 'POST', headers: {
      Origin: f.origin, 'X-Hayate-WebUI': '1', 'content-type': 'audio/wav', 'content-length': MAX_AUDIO + 1,
    } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(oversized, 413);
  f.auth(false);
  assert.equal((await f.call('/transcriptions', Buffer.from('fake-browser-audio-data'), { 'content-type': 'audio/webm' })).status, 401);
  assert.equal(f.providerCalls.length, 0);
});

test('provider errors are explicit, sanitized, and never automatically retried', async t => {
  const f = await fixture(t); await f.call('/settings', JSON.stringify(f.settings)); f.providerStatus(401);
  const response = await f.call('/transcriptions', Buffer.from('fake-browser-audio-data'), { 'content-type': 'audio/webm' });
  assert.equal(response.status, 502); assert.match((await response.json()).error, /HTTP 401.*not automatically retried/); assert.equal(f.providerCalls.length, 1);
});

test('provider target checks DNS results, private HTTP allowlists, metadata and redirects by construction', async () => {
  const target = baseUrl => ({ baseUrl, provider: 'openai' });
  await assert.rejects(providerTarget(target('http://127.0.0.1:8000/v1'), []), /HTTP/);
  await assert.rejects(providerTarget(target('https://private.example/v1'), [], async () => [{ address: '10.0.0.1', family: 4 }]), /Private/);
  await assert.rejects(providerTarget(target('http://169.254.169.254'), ['http://169.254.169.254']), /Metadata/);
  await assert.rejects(providerTarget(target('https://user:password@example.org'), []), /credentials/);
  const checked = await providerTarget(target('http://127.0.0.1:8000/v1'), ['http://127.0.0.1:8000']);
  assert.equal(checked.url.pathname, '/v1/audio/transcriptions'); assert.equal(checked.address.address, '127.0.0.1');
});

test('local model runtime requires explicit opt-in', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/settings', JSON.stringify({ ...f.settings, provider: 'local', model: 'base' }))).status, 409);
  assert.equal((await f.call('/models/download', JSON.stringify({ model: 'base' }))).status, 400);
});

test('local model catalog rejects arbitrary names and concurrent downloads reserve one slot', async t => {
  const f = await fixture(t, true);
  const catalog = await (await f.call('/settings')).json();
  assert.ok(catalog.models.some(model => model.id === 'large-v3-turbo'));
  assert.equal((await f.call('/settings', JSON.stringify({ ...f.settings, provider: 'local', model: 'large-v3-turbo' }))).status, 200);
  assert.equal((await f.call('/models/download', JSON.stringify({ model: '../../anything' }))).status, 400);
  const responses = await Promise.all([
    f.call('/models/download', JSON.stringify({ model: 'base' })),
    f.call('/models/download', JSON.stringify({ model: 'base' })),
  ]);
  assert.deepEqual(responses.map(r => r.status).sort(), [202, 429]);
  assert.equal((await f.call('/models/cancel', '{}')).status, 200);
});
