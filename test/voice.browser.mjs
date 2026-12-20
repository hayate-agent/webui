import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const features = ['voice-turn-v1', 'standalone-chats'];
const streams = ['pilot', 'regular'].map(id => ({ id, title: id === 'pilot' ? 'Voice pilot chat' : 'Regular text chat', projectId: null }));
const admissions = [], cancelled = [];
const backend = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const out = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (url.pathname === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [] });
  if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (url.pathname === '/api/workspace/state') return out({ projects: [], streams: [], settings: {} });
  if (url.pathname === '/api/workspace/agents') return out({ agents: [{ id: 'hermes', name: 'Hermes Pilot', capabilities: ['projects', 'streams', 'messages', 'activity'], features }] });
  if (url.pathname.startsWith('/api/workspace/agents/hermes/')) {
    let capability, input;
    if (req.method === 'GET') { capability = url.searchParams.get('capability'); input = JSON.parse(url.searchParams.get('input')); }
    else { let body = ''; for await (const chunk of req) body += chunk; ({ capability, input } = JSON.parse(body)); }
    if (capability === 'projects') return out({ projects: [], features });
    if (capability === 'streams') return out({ streams, features });
    if (input.action === 'read') return out({ ...streams.find(row => row.id === input.streamId), messages: [], busy: false, voiceAvailable: input.streamId === 'pilot' });
    if (input.action === 'send') { admissions.push(input); return out({ accepted: true, admissionId: `run_${String(admissions.length).padStart(32, '0')}` }); }
    if (input.action === 'submission-status') return out({ status: 'completed', messageId: 'native-' + input.id, text: 'Das ist die Antwort.' });
    if (input.action === 'outline') return out({ messages: [] });
    return out({ events: [], head: 0 });
  }
  if (url.pathname.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  return out({}, 404);
});
backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
const origin = `http://127.0.0.1:${reserve.address().port}`; await new Promise(resolve => reserve.close(resolve));
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}`,
  voice: {
    listen({ onFinal }) { return { write() {}, end() { onFinal('Was kommt als Nächstes?'); } }; },
    async *speak(text, signal) {
      assert.equal(text, 'Das ist die Antwort.');
      yield Buffer.alloc(4096, 1);
      await sleep(3500, undefined, { signal }).catch(() => cancelled.push(true));
      if (!signal.aborted) yield Buffer.alloc(4096, 2);
    },
  },
});
let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    let nodesStarted = 0, nodesStopped = 0, tracksStopped = 0;
    window.voiceProbe = () => ({ nodesStarted, nodesStopped, tracksStopped });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() { tracksStopped++; } }], getAudioTracks: () => [] }) } });
    window.AudioContext = class {
      state = 'running'; currentTime = 0; destination = {};
      audioWorklet = { addModule: async () => {} };
      async resume() {} async close() { this.state = 'closed'; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createBuffer(_channels, len, rate) { const data = new Float32Array(len); return { duration: len / rate, getChannelData: () => data }; }
      createBufferSource() { return { connect() {}, disconnect() {}, start() { nodesStarted++; }, stop() { nodesStopped++; } }; }
    };
    window.AudioWorkletNode = class { port = {}; constructor() { window.pushVoice = async (n, amp) => { for (let i = 0; i < n; i++) { this.port.onmessage({ data: new Int16Array(320).fill(amp).buffer }); await new Promise(resolve => setTimeout(resolve, 20)); } };  } disconnect() {} };
  });
  await page.goto(origin);
  await page.getByText('Hermes Pilot', { exact: true }).first().click();
  await page.getByText('Voice pilot chat', { exact: true }).first().click();
  const editor = page.locator('.bui-composer textarea'); await editor.fill('Entwurf darf bleiben');
  const voice = page.getByRole('button', { name: 'Sprachgespräch', exact: true }); await voice.click();
  await page.getByText('Bereit · sprich einfach', { exact: true }).waitFor();
  await page.evaluate(async () => { await pushVoice(8, 3200); await pushVoice(40, 0); });
  await page.getByText('Spricht · du kannst reinsprechen', { exact: true }).waitFor();
  await page.waitForFunction(() => voiceProbe().nodesStarted === 1);
  await page.evaluate(async () => { await pushVoice(9, 3200); await pushVoice(40, 0); });
  await page.waitForFunction(() => voiceProbe().nodesStopped >= 1 && voiceProbe().nodesStarted >= 2);
  assert.equal(cancelled.length, 1);
  assert.equal(admissions.length, 2);
  assert.ok(admissions.every(row => row.streamId === 'pilot' && row.responseStyle === 'voice-brief'));
  assert.equal(await editor.inputValue(), 'Entwurf darf bleiben');
  await page.setViewportSize({ width: 390, height: 844 });
  const finish = page.getByRole('button', { name: 'Beenden', exact: true });
  assert.ok((await finish.boundingBox()).height >= 44);
  await finish.press('Escape');
  assert.equal(await page.getByRole('region', { name: 'Sprachgespräch' }).count(), 0);
  assert.equal(await page.evaluate(() => voiceProbe().tracksStopped), 1);
  assert.equal(await editor.inputValue(), 'Entwurf darf bleiben');
  assert.deepEqual(errors, []);
  console.log('Voice UI: selected chat, fixture microphone, authenticated real WebSocket, two hands-free turns, local interruption, mobile Escape and unchanged draft');
} finally { await browser?.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
