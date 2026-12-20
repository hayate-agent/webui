import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createDashboard } from '../server/server.mjs';
import { briefVoiceText } from '../server/voice-session.mjs';
import { voiceActivity } from '../dashboard/public/voice-conversation.js';
import { voiceWorker } from '../server/voice-audio.mjs';
import { request as httpRequest } from 'node:http';

async function listen(handler) {
  const server = createServer(handler); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}`, stop() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
const socketURL = origin => origin.replace('http:', 'ws:') + '/api/webui/voice/v1';

test('short replies are not chopped or read from rich text', () => {
  assert.equal(briefVoiceText('Es ist fertig. Der Bericht ist im Chat.'), 'Es ist fertig. Der Bericht ist im Chat.');
  for (const text of ['A. What? Why!', 'https://example.test', '- List\n- second', 'kurz '.repeat(50), 'a'.repeat(41)]) {
    assert.equal(briefVoiceText(text), 'Die ausführliche Antwort steht im Chat.');
  }
  assert.equal(briefVoiceText('...'), '');
});

test('VAD ignores isolated sounds and holds a short thinking pause', () => {
  const vad = voiceActivity(), quiet = new Int16Array(320), sound = quiet.map(() => 4000);
  assert.equal(vad(sound, false), ''); assert.equal(vad(quiet, false), '');
  assert.equal(vad(sound, false), ''); assert.equal(vad(sound, false), ''); assert.equal(vad(sound, false), 'start');
  for (let i = 0; i < 30; i++) assert.equal(vad(quiet, true), '');
  vad(sound, true);
  for (let i = 0; i < 37; i++) assert.equal(vad(quiet, true), '');
  assert.equal(vad(quiet, true), 'end');
});

test('native transport completes only after an exact final and DONE on the same stream', async t => {
  let done = true;
  const target = await listen(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"transcript.text.delta","delta":"Old"}\n\n');
    for await (const _ of req) {}
    res.end('data: {"type":"transcript.text.done","text":"Final"}\n\n' + (done ? 'data: [DONE]\n\n' : ''));
  });
  t.after(() => target.stop());
  const worker = voiceWorker(new URL(target.origin), {}, httpRequest);
  const take = () => new Promise(resolve => {
    const stream = worker.listen({ onFinal: resolve, onError: () => resolve('failure') }); stream.write(Buffer.alloc(640)); stream.end();
  });
  assert.equal(await take(), 'Final'); done = false; assert.equal(await take(), 'failure');
});

test('auth, one owned target, two exact submissions, barge-in and closure over real WebSocket', { timeout: 10000 }, async t => {
  const requests = [], approvals = [], aborts = [], run = 'run_' + '1'.repeat(32);
  const upstream = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/auth') return json({ required: true, authenticated: req.headers.cookie === 'trusted=yes' });
    if (!url.pathname.startsWith('/api/workspace/agents/pilot/') || req.headers.cookie !== 'trusted=yes') return json({}, 403);
    let input;
    if (req.method === 'POST') { const chunks = []; for await (const chunk of req) chunks.push(chunk); ({ input } = JSON.parse(Buffer.concat(chunks).toString())); }
    else input = JSON.parse(url.searchParams.get('input'));
    requests.push(input);
    if (input.action === 'read') return json({ id: input.streamId, voiceAvailable: input.streamId === 'owned' });
    if (input.action === 'send') return json({ accepted: true, admissionId: run });
    if (input.action === 'submission-status') return json(approvals.length ? { status: 'approval' } : { status: 'completed', messageId: 'native-' + input.id, text: 'Das ist die Antwort.' });
    return json({}, 404);
  });
  t.after(() => upstream.stop());
  const port = await listen(); const origin = port.origin; await port.stop();
  const voice = {
    listen({ onFinal, signal }) {
      let size = 0; signal.addEventListener('abort', () => aborts.push('input'), { once: true });
      return { write: frame => { size += frame.length; }, end: () => onFinal(size ? 'Was kommt als Nächstes?' : '') };
    },
    async *speak(text, signal) {
      assert.equal(text, 'Das ist die Antwort.');
      yield Buffer.alloc(640, 1);
      await sleep(500, undefined, { signal }).catch(() => aborts.push('audio'));
      if (!signal.aborted) yield Buffer.alloc(640, 2);
    },
  };
  const dashboard = await createDashboard({ origin, upstream: upstream.origin, voice });
  t.after(() => dashboard.stop());
  assert.equal((await fetch(origin + '/api/webui/voice/v1')).status, 401);
  assert.equal((await fetch(origin + '/api/webui/voice/v1', { headers: { cookie: 'trusted=yes' } })).status, 204);
  async function connect(headers) {
    const ws = new WebSocket(socketURL(origin), 'hayate.voice.v1', { headers });
    const queue = []; ws.on('message', (data, binary) => queue.push(binary ? data : JSON.parse(data.toString())));
    await once(ws, 'open');
    const until = async predicate => {
      for (let i = 0; i < 120; i++) { const hit = queue.find(predicate); if (hit) return hit; await sleep(20); }
      throw Error('Missing Voice frame: ' + JSON.stringify(queue));
    };
    return { ws, until, write: frame => ws.send(JSON.stringify(frame)) };
  }
  await assert.rejects(connect({ origin }));
  await assert.rejects(connect({ origin: 'https://wrong.test', cookie: 'trusted=yes' }));
  const foreign = await connect({ origin, cookie: 'trusted=yes' });
  foreign.write({ type: 'bind', agentId: 'pilot', streamId: 'not-owned' });
  assert.equal((await foreign.until(frame => frame.type === 'error')).code, 'unavailable');
  const { ws, until, write } = await connect({ origin, cookie: 'trusted=yes' });
  write({ type: 'bind', agentId: 'pilot', streamId: 'owned' });
  await until(frame => frame.type === 'ready');
  const turn = id => { write({ type: 'start', id }); ws.send(Buffer.alloc(640)); write({ type: 'end', id }); };
  turn(1); await until(frame => Buffer.isBuffer(frame) && frame.readUInt32LE(0) === 1);
  write({ type: 'interrupt' });
  turn(2); await until(frame => Buffer.isBuffer(frame) && frame.readUInt32LE(0) === 2);
  assert.ok(aborts.includes('audio'));
  const submitted = requests.filter(x => x.action === 'send');
  assert.equal(submitted.length, 2); assert.notEqual(submitted[0].id, submitted[1].id);
  assert.ok(submitted.every(x => x.streamId === 'owned' && x.responseStyle === 'voice-brief' && !x.mode));
  assert.deepEqual(requests.filter(x => x.voice).map(x => [x.id, x.runId]), submitted.map(x => [x.id, run]));
  approvals.push(true); turn(3); assert.equal((await until(frame => frame.type === 'error')).code, 'approval');
  assert.equal(requests.filter(x => x.action === 'send').length, 3);
  assert.ok(!requests.some(x => ['stop', 'dialog-answer'].includes(x.action)));
});
