import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboard } from '../server/server.mjs';

const streams = ['s1', 's2'].map(id => ({ id, title: id, projectId: null, updatedAt: 1, messages: [] }));
const sent = [];
const backend = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  if (req.url === '/api/auth') return json({ required: false, authenticated: true });
  if (req.url === '/api/state') return json({ agent: 'a', chats: [], backends: { workspaces: 1 } });
  if (req.url === '/api/workspace/capabilities') return json({ workspaces: 1 });
  if (req.url === '/api/workspace/state') return json({ agent: 'a', projects: [], streams, roots: ['/w'], settings: {} });
  if (req.url === '/api/preferences') return json({ theme: 'green', mode: 'system', hidden: [], revision: 0 });
  if (req.url.startsWith('/api/workspace/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (req.url.endsWith('/messages')) { sent.push(Buffer.concat(chunks).toString()); return json({ accepted: true }); }
  res.writeHead(404); res.end('{}');
});
let release;
const provider = createServer(async (req, res) => {
  for await (const _ of req);
  if (release) await new Promise(resolve => { release = resolve; });
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: 'Das ist diktiert.' }));
});
const listen = async server => { await new Promise(r => server.listen(0, '127.0.0.1', r)); return `http://127.0.0.1:${server.address().port}`; };
const upstream = await listen(backend), providerOrigin = await listen(provider);
const reserve = createServer(), origin = await listen(reserve); await new Promise(r => reserve.close(r));
const directory = await mkdtemp(path.join(tmpdir(), 'speech-browser-'));
const dashboard = await createDashboard({ origin, upstream, speech: { directory, allowedOrigins: [providerOrigin] } });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.stoppedTracks = 0;
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() { window.stoppedTracks++; } }] }) } });
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type.startsWith('audio/webm'); }
      constructor() { this.state = 'inactive'; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob(['fake-browser-recording-data']) }); this.onstop?.(); }); }
    };
  });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.locator('.workspace-stream-row button').filter({ hasText: 's1' }).first().click();
  const editor = page.locator('.bui-composer textarea');
  await editor.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Record speech', exact: true }).count(), 0, 'disabled feature has no visible mic');
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByText('Spracheingabe / Speech input', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Spracheingabe aktivieren').check();
  await dialog.getByLabel('API-Basis-URL').fill(providerOrigin + '/v1');
  await dialog.getByLabel('Modell', { exact: true }).fill('test-model');
  assert.equal(await dialog.getByLabel('Sprache', { exact: true }).count(), 0, 'no language switch');
  assert.equal(await dialog.getByLabel('Transkriptionshinweis (optional)', { exact: true }).count(), 0, 'no prompt workaround');
  await dialog.getByLabel('API-Schlüssel (leer = unverändert)').fill('test-secret');
  await dialog.getByRole('button', { name: 'Speichern', exact: true }).click();
  await dialog.getByText(/Gespeichert\. Mikrofonbutton/).waitFor();
  assert.equal(await dialog.getByLabel('API-Schlüssel (leer = unverändert)').inputValue(), '');
  assert.equal(await dialog.getByRole('button', { name: 'large-v3-turbo herunterladen / auswählen', exact: true }).count(), 1, 'stronger managed model is discoverable');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await editor.fill('Vorhandener Text.');
  const mic = page.locator('.bui-composer button[aria-pressed]');
  const idleBox = await editor.boundingBox();
  const idleMicBox = await mic.boundingBox();
  const idleColor = await mic.evaluate(el => getComputedStyle(el).backgroundColor);
  await mic.click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).waitFor();
  assert.deepEqual(await editor.boundingBox(), idleBox, 'recording does not move or resize editor');
  assert.deepEqual(await mic.boundingBox(), idleMicBox, 'same microphone stays in place');
  assert.equal(await mic.getAttribute('aria-pressed'), 'true');
  await page.waitForFunction(color => getComputedStyle(document.querySelector('.bui-composer button[aria-pressed]')).backgroundColor !== color, idleColor);
  assert.notEqual(await mic.evaluate(el => getComputedStyle(el).backgroundColor), idleColor, 'active mic has a colored fill');
  assert.equal(await page.getByRole('button', { name: /Cancel recording|Abbrechen/ }).count(), 0, 'no extra cancel button');
  await page.locator('.bui-composer .speech-recording-status').filter({ hasText: /Aufnahme läuft/ }).waitFor();
  await editor.fill('Vorhandener Text. Weiter getippt.');
  await editor.press('Enter'); assert.equal(sent.length, 0, 'Enter is blocked during recording');
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.bui-composer textarea').value.includes('Das ist diktiert.'));
  assert.equal(await editor.inputValue(), 'Vorhandener Text. Weiter getippt.\nDas ist diktiert.');
  assert.equal(sent.length, 0, 'transcription never automatically sends');
  assert.ok(await page.evaluate(() => stoppedTracks > 0), 'microphone tracks closed');
  await page.getByRole('button', { name: 'Record speech', exact: true }).click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).waitFor();
  await page.locator('.workspace-stream-row button').filter({ hasText: 's2' }).first().click();
  await page.waitForTimeout(100);
  assert.equal(await editor.inputValue(), '', 'chat switch cancels recording and does not insert into other chat');
  await page.getByRole('button', { name: 'Record speech', exact: true }).click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).waitFor();
  await editor.press('Escape');
  assert.equal(await editor.inputValue(), '', 'cancel discards recording');
  assert.equal(sent.length, 0);
  // Narrow composer and reduced motion retain the same stable toggle and status.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => parseFloat(document.documentElement.style.getPropertyValue('--vv-height')) === window.innerHeight);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const mobileBox = await editor.boundingBox();
  const mobileMicBox = await mic.boundingBox();
  // Hold a provider response until after navigation: its result must never reach s1.
  release = true;
  await page.getByRole('button', { name: 'Record speech', exact: true }).click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).waitFor();
  assert.deepEqual(await editor.boundingBox(), mobileBox, 'recording does not shift mobile editor');
  assert.equal(await page.locator('.bui-composer .speech-recording-status').evaluate(el => getComputedStyle(el, '::before').animationName), 'none', 'reduced motion keeps recording indicator static');
  await page.waitForTimeout(250);
  assert.equal(await mic.evaluate(el => {
    const sample = document.createElement('span'); sample.style.color = 'var(--danger)'; el.append(sample);
    const expected = getComputedStyle(sample).color; sample.remove();
    return getComputedStyle(el).backgroundColor === expected;
  }), true, 'recording fill beats outline and hover utility colors');
  await page.screenshot({ path: '/tmp/webui-stt-recording-mobile.png' });
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  for (let i = 0; i < 50 && typeof release !== 'function'; i++) await page.waitForTimeout(20);
  assert.equal(typeof release, 'function', 'transcription has reached provider');
  assert.deepEqual(await editor.boundingBox(), mobileBox, 'transcription does not shift mobile editor');
  assert.deepEqual(await mic.boundingBox(), mobileMicBox, 'transcription does not shift mobile mic');
  assert.equal(await mic.isDisabled(), true, 'mic is disabled while transcription is pending');
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  await page.getByRole('button', { name: 'Conversations', exact: true }).filter({ visible: true }).click();
  await page.locator('.workspace-stream-row button').filter({ hasText: 's1' }).first().click();
  release(); release = undefined;
  await page.waitForTimeout(150);
  assert.equal(await editor.inputValue(), 'Vorhandener Text. Weiter getippt.\nDas ist diktiert.', 'late result cannot change another draft');
  // A silent provider/proxy must not leave the editor busy indefinitely.
  await page.evaluate(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = delay => timeout(delay === 60000 ? 150 : delay);
    const fetch = window.fetch;
    window.fetch = (url, options) => String(url).endsWith('/transcriptions')
      ? new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
      : fetch(url, options);
  });
  const beforeTimeout = await editor.inputValue();
  await page.getByRole('button', { name: 'Record speech', exact: true }).click();
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.bui-composer').dataset.speechBusy === 'false');
  assert.equal(await editor.inputValue(), beforeTimeout, 'timeout preserves existing draft');
  assert.equal(await mic.isEnabled(), true, 'timeout restores usable microphone');
  assert.equal(sent.length, 0, 'timeout never sends chat');
  // Browser STT works without MediaRecorder or the Hayate transcription route.
  const uploads = [];
  page.on('request', req => { if (req.url().includes('/speech/v1/') && req.method() === 'POST') uploads.push(req.url()); });
  await page.evaluate(() => {
    window.MediaRecorder = undefined;
    window.SpeechRecognition = class {
      get processLocally() { return this.local; }
      set processLocally(value) { this.local = value; }
      start() { window.recognition = this; }
      stop() { this.onresult({ results: [Object.assign([{ transcript: 'Im Browser.' }], { isFinal: true })] }); this.onend(); }
      abort() { this.aborted = true; }
    };
  });
  await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
  await page.getByText('Spracheingabe / Speech input', { exact: true }).click();
  await dialog.getByLabel('Provider', { exact: false }).first().selectOption('device');
  await dialog.getByLabel(/Browsersprache/).fill('de-DE');
  await dialog.getByRole('button', { name: 'Speichern', exact: true }).click();
  await dialog.getByText(/Gespeichert. Die Auswahl/).waitFor();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await mic.click();
  assert.deepEqual(await page.evaluate(() => [window.recognition.processLocally,window.recognition.lang]), [true,'de-DE']);
  await mic.click();
  assert.equal(await editor.inputValue(), beforeTimeout + '\nIm Browser.');
  await mic.click(); await editor.press('Escape');
  assert.equal(await page.evaluate(() => window.recognition.aborted),true);
  await page.evaluate(() => window.recognition.stop());
  assert.equal(await editor.inputValue(),beforeTimeout + '\nIm Browser.');
  assert.deepEqual(uploads,[]); assert.equal(sent.length,0);
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log('speech browser: settings, recording, append, blocked send, cancel and chat switch PASS');
} finally {
  await browser.close(); await dashboard.stop();
  for (const server of [backend, provider]) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  await rm(directory, { recursive: true, force: true });
}
