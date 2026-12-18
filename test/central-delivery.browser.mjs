import { chromium, firefox } from 'playwright';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Real HTTP/1.1 connections: seven peers cannot answer while the selected
// agent is being used. No route mocks (they would change browser scheduling).
const agents = Array.from({ length: 8 }, (_, i) => ({ id: 'peer' + i, name: 'Peer ' + i, connected: true,
  capabilities: ['projects', 'streams', 'messages', 'activity'], features: [] }));
const features = ['standalone-chats', 'idempotent-stream-create', 'async-chat-create-v1', 'turn-control-v1'];
const posts = [], creates = [], journal = new Map(), delayed = new Set();
let ready = false, release, mode = 'busy', listReads = 0, healthy = false;
const rounds = process.argv.includes('--stress') ? 100 : 1;
const samples = [];
const backend = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const out = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-commands-v1': 1 });
  if (url.pathname === '/api/workspace/state') return out({ agent: 'Central', streams: [], projects: [], settings: {} });
  if (url.pathname === '/api/workspace/agents') return out({ agents });
  if (url.pathname.startsWith('/api/workspace/operations/')) return out(journal.get(url.pathname.split('/').pop()) ?? { state: 'unknown' });
  if (!url.pathname.startsWith('/api/workspace/agents/')) return out({}, 404);
  if (!url.pathname.includes('/peer7/')) { delayed.add(url.pathname); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input, opId } = raw ? JSON.parse(raw) : { capability: url.searchParams.get('capability'), input: JSON.parse(url.searchParams.get('input')) };
  if (capability === 'projects') return out({ projects: [] });
  if (input.action === 'list') {
    listReads++;
    if (!ready) await new Promise(resolve => { release = resolve; });
    else if (creates.length === 1) return; // lost sidebar reply
    else if (creates.length > 1) return out({ error: 'list unavailable' }, 502);
    return out({ streams: creates, features });
  }
  if (input.action === 'create') {
    const stream = { id: 'chat' + creates.length, projectId: null, title: input.title };
    creates.push(stream); return out(stream);
  }
  if (input.action === 'read' && input.streamId === 'chat0') return; // even the first history read stalls
  if (input.action === 'read') return out({ id: input.streamId, messages: [], busy: false });
  if (input.action === 'submission-status') return out({ status: 'unknown' });
  if (input.action === 'send') {
    posts.push({ input, opId });
    if (mode === 'busy') return out({ refused: 'busy' });
    const result = mode === 'queued' ? { disposition: 'queued', deliveryStatus: 'steer-queued' } : { disposition: 'started' };
    if (mode === 'lost') { journal.set(opId, { state: 'completed', ok: true, result }); return out({ error: 'lost ACK' }, 502); }
    return out(result);
  }
  return out({}, 404);
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => {
  if (!healthy) return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    ws.send(JSON.stringify({ type: 'changed', revision: 'one' }));
    ws.on('message', data => {
      const frame = JSON.parse(data);
      if (frame.input?.action !== 'create') return;
      const result = { id: 'chat' + creates.length, projectId: null, title: frame.input.title };
      creates.push(result); ws.send(JSON.stringify({ type: 'ack', opId: frame.opId, ok: true, result }));
    });
  });
});
backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
const origin = `http://127.0.0.1:${reserve.address().port}`; reserve.close(); await once(reserve, 'close');
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const engine = process.argv.includes('--firefox') ? firefox : chromium;
const browser = await engine.launch();
async function scenario(index) {
  ready = false; release = undefined; mode = 'busy'; listReads = 0;
  healthy = process.argv.includes('--live') || index % 2 === 1;
  posts.length = creates.length = 0; journal.clear(); delayed.clear();
  const context = await browser.newContext(); context.setDefaultTimeout(8000);
  const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const times = window.times = {};
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); this.addEventListener('open', () => { window.liveOpened = true; }); }
    };
    document.addEventListener('click', event => {
      if (event.target.closest('[aria-label="New chat with Peer 7"]')) times.click ??= performance.now();
    }, true);
    document.addEventListener('focusin', event => {
      if (times.click && event.target.matches('.bui-composer textarea')) times.edit ??= performance.now() - times.click;
    });
    // Observe the actual button transitions, not an arbitrary later frame
    // (a successful send may already have unlocked by the first paint).
    document.addEventListener('submit', event => {
      if (!event.target.matches('.bui-composer') || times.submit !== undefined) return;
      times.submit = performance.now();
      const send = event.target.querySelector('button[type=submit]');
      new MutationObserver(() => {
        if (send.disabled && times.feedback === undefined) {
          times.feedback = performance.now() - times.submit;
          requestAnimationFrame(() => { times.frame = performance.now() - times.submit; });
        }
        if (!send.disabled && times.ack !== undefined && times.unlock === undefined) {
          times.unlock = performance.now() - times.ack;
          requestAnimationFrame(() => { times.nextPaint = performance.now() - times.ack; });
        }
      }).observe(send, { attributes: true, attributeFilter: ['disabled'] });
    }, true);
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      const value = await json.call(this);
      if (value?.disposition === 'started') times.ack ??= performance.now();
      return value;
    };
  });
  await page.goto(origin);
  if (healthy) await page.waitForFunction(() => window.liveOpened === true);
  const draft = page.getByLabel('Next project step');
  const retry = page.getByRole('button', { name: 'Retry message', exact: true });
  const start = () => page.getByRole('button', { name: 'New chat with Peer 7', exact: true }).click();
  const send = async text => { await draft.fill(text); await draft.press('Enter'); };
  const settled = () => page.waitForFunction(() => !document.querySelector('.bui-composer button[type=submit]').disabled && !document.querySelector('.bui-composer textarea').value);
  await start();
  await page.waitForFunction(() => document.activeElement?.matches('.bui-composer textarea'));
  await send('cold');
  await page.locator('.workspace-error').filter({ hasText: 'Checking agent connection' }).waitFor();
  if (index === 0) {
    await page.getByRole('button', { name: 'Cancel send' }).click();
    assert.equal(await draft.inputValue(), 'cold');
    await page.getByRole('button', { name: 'Send ↑' }).click();
    await page.getByRole('button', { name: 'Cancel send' }).waitFor();
  }
  assert.equal(creates.length, 0); assert.ok(delayed.size > 0);
  assert.equal(listReads, 1, 'one selected stream read, not one per click');
  // Keep the delayed response outstanding through the first visible frame.
  await page.waitForFunction(() => Number.isFinite(window.times.frame));
  ready = true; release();
  await retry.waitFor(); assert.equal(creates.length, 1); assert.equal(posts.length, 1);
  mode = 'started'; await retry.click(); await retry.waitFor({ state: 'hidden' }); await settled();
  await page.waitForFunction(() => Number.isFinite(window.times.nextPaint));
  assert.deepEqual(posts[0].input, posts[1].input); assert.ok(posts[0].opId); assert.notEqual(posts[0].opId, posts[1].opId);
  assert.equal(creates.length, 1);
  mode = 'busy'; await send('second'); await retry.waitFor(); mode = 'queued'; await retry.click(); await settled();
  assert.deepEqual(posts[2].input, posts[3].input); assert.equal(await retry.count(), 0);
  mode = 'lost'; await send('lost'); await retry.waitFor(); await retry.click(); await settled();
  assert.equal(posts.length, 5, 'journal ACK after lost HTTP reply must not send again');
  mode = 'started'; await start(); await send('new'); await settled();
  assert.equal(creates.length, 2); assert.equal(posts.length, 6);
  assert.equal(await page.locator('.workspace-error:visible').count(), 0);
  if (index === 0) {
    // Opening a second tab must not submit or inherit the first tab's draft.
    await draft.fill('private draft');
    const other = await page.context().newPage();
    await other.goto(origin);
    await other.getByRole('button', { name: 'New chat with Peer 7' }).waitFor();
    assert.equal(await other.getByLabel('Next project step').inputValue(), '');
    await other.close();
    assert.equal(await draft.inputValue(), 'private draft');
    assert.equal(posts.length, 6);
  }
  assert.deepEqual(errors, []);
  const times = await page.evaluate(() => {
    const requests = performance.getEntriesByType('resource').filter(entry => entry.name.includes('/peer7/read?') && entry.name.includes('capability=streams'));
    return { ...window.times, network: requests[0]?.requestStart - requests[0]?.startTime };
  });
  for (const key of ['edit', 'feedback', 'network', 'unlock', 'frame', 'nextPaint']) assert.ok(Number.isFinite(times[key]) && times[key] >= 0, JSON.stringify(times));
  samples.push(times);
  await context.close();
}
try {
  for (let index = 0; index < rounds; index++) await scenario(index);
  const p95 = key => samples.map(sample => sample[key]).sort((a, b) => a - b)[Math.ceil(rounds * 0.95) - 1];
  console.log(engine.name(), rounds, 'cold start, delayed/failed list, native ACKs, lost reply passed; p95 (ms)',
    Object.fromEntries(['edit', 'feedback', 'network', 'unlock', 'frame', 'nextPaint'].map(key => [key, p95(key)])));
} finally {
  await browser.close(); backend.closeAllConnections(); backend.close(); await dashboard.stop();
}
