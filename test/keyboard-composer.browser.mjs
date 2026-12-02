import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
let submitted, created, forkRequest, archived = false, aborted = false;
let added = false, renamed, rolled = false, releaseSend, delivered = false;
const chats = Array.from({ length: 45 }, (_, index) => ({ id: `session-${index}`, title: `PI session ${index}`, projectId: null }));
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi-host', name: 'My PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/pi-host/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: ['pi-host-v1', 'pi-live-v1'] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'fork') { forkRequest = input; chats.push({ id: 'forked-session', title: 'Chosen PI session · Fork', projectId: null }); return out({ id: 'forked-session', title: 'Chosen PI session · Fork', projectId: null }); }
  if (capability === 'streams' && input.action === 'create') { created = input; return out({ id: 'session', projectId: null, title: input.title }); }
  if (input.action === 'pi' && input.route === '/api/pi/sessions') return out({ roots: ['/fixture/project'], sessions: [] });
  if (input.action === 'pi-chats' && input.operation === 'list') return out({ sessions: [{ id: 'chosen', name: 'Chosen PI session', cwd: '/fixture/project', owner: 'tui', chatStatus: 'unselected' }] });
  if (input.action === 'pi-chats' && input.operation === 'preview') return out({ messages: [{ role: 'user', text: 'Investigate build warnings' }, { role: 'assistant', text: 'Found the compiler issue' }] });
  if (input.action === 'pi-chats' && input.operation === 'rename') { renamed = input.name; return out({ renamed: true }); }
  if (input.action === 'pi-chats' && input.operation === 'set') { if (input.status === 'active') added = true; else archived = true; return out({ updated: true }); }
  if (capability === 'streams') return out({ streams: [...chats, ...(!archived ? [{ id: 'session', title: 'Existing PI conversation', projectId: null }] : []), ...(added ? [{ id: 'chosen', title: 'Chosen PI session', projectId: null }] : [])], features: ['pi-host-v1', 'pi-live-v1', 'standalone-chats', 'idempotent-stream-create', 'pi-chat-bindings', 'chat-fork-v1'] });
  if (input.action === 'read' && delivered) return out({ id: 'session', title: 'Existing PI conversation', messages: [{ id: 'delivered-followup', role: 'user', text: 'Continue in the same session' }] });
  if (input.action === 'read') return out({ id: 'session', title: 'Existing PI conversation', busy: false, before: input.before ? null : 'call', messages: rolled ? [{ id: 'latest', role: 'assistant', text: 'New output after context window rolled' }] : input.before ? [{ id: 'old', role: 'user', text: 'Earlier question' }] : [{ id: 'call', role: 'assistant', text: 'Inspecting your project\n\n## Findings\n\n- First finding\n- Second finding\n\n```js\nconst answer = 42;\n```\n\n| Item | Status |\n| --- | --- |\n| Build | Ready |', thinking: 'Checking project dependencies first', toolCalls: [{ id: 'tool', name: 'read', arguments: { path: 'README.md' } }] }, { id: 'result', role: 'toolResult', toolName: 'read', toolCallId: 'tool', text: 'README contents' }] });
  if (input.action === 'submission-status') return out({ status: input.streamId === 'session-0' ? 'accepted' : 'unknown' });
 if (input.action === 'send') { submitted = input; if (input.text === 'Delayed followup acknowledgement') await new Promise(resolve => { releaseSend = resolve; }); if (!input.mode) { res.statusCode = 409; return out({ error: 'PI busy: choose steer or followUp explicitly' }); } return out({ disposition: 'started' }); }
  if (input.action === 'pi' && input.route.endsWith('/abort')) { aborted = true; return out({ stopped: true }); }
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
let legacy = false;
const upstream = backend.listeners('request')[0];
backend.removeAllListeners('request');
backend.on('request', (req, res) => {
 if (legacy && req.url === '/api/state') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ agent: 'Legacy', backends: {}, chats: [{ id: 'old-chat', title: 'Legacy conversation', updatedAt: 1 }] })); }
 if (legacy && req.url.startsWith('/api/chats')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ id: 'old-chat', title: 'Legacy conversation', messages: [] })); }
 return upstream(req, res);
});

const browser = await chromium.launch({ headless: true });
// A phone and an unfolded foldable (tall, wide-ish inner screen): the soft keyboard covers the lower
// part of the screen, and the browser reports that only through the VISUAL viewport.
const fakeVisualViewport = () => {
  const target = new EventTarget();
  const vv = Object.assign(target, { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
  window.__keyboard = open => { vv.height = open ? Math.round(innerHeight * 0.55) : innerHeight; vv.dispatchEvent(new Event('resize')); };
};
try {
  for (const [name, width, height] of [['phone', 390, 844], ['foldable unfolded', 673, 841], ['small phone', 320, 568], ['small phone with larger system text', 320, 568]]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await context.addInitScript(fakeVisualViewport);
    const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    // System fonts differ between macOS, Debian and GitHub's Ubuntu runners.
    // Larger inherited text also wraps controls: exercise real overflow, not a
    // particular platform's lucky font metrics.
    if (name.includes('larger')) await page.evaluate(() => document.documentElement.style.fontSize = '18px');
    // The workspace replaces the first header while it mounts: wait for it, then use ITS drawer button.
    await page.locator('.workspace-screen:not([hidden])').waitFor();
    const toggle = page.locator('.workspace-screen .nav-toggle:visible').first();
    await toggle.waitFor();
    await toggle.click();
    await page.getByRole('button', { name: /Existing PI conversation/ }).first().click();
    await page.locator('aside').waitFor({ state: 'hidden' });
    await page.locator('.ui-composer-host textarea').first().waitFor();
    const bottom = async () => page.evaluate(() => {
      const field = document.querySelector('.ui-composer-host textarea').getBoundingClientRect();
      const host = document.querySelector('.ui-composer-host')?.getBoundingClientRect();
      return { field: Math.round(field.bottom), host: Math.round(host?.bottom ?? field.bottom), visible: Math.round(window.visualViewport.height), top: Math.round(field.top), scroll: window.scrollY };
    });
    const closed = await bottom();
    assert.ok(closed.host <= closed.visible + 1, `${name}: composer inside the screen without keyboard ${JSON.stringify(closed)}`);
    await page.evaluate(() => window.__keyboard(true)); await page.waitForTimeout(150);
    const open = await bottom();
    assert.ok(open.visible < height * 0.6, `${name}: the fake keyboard shrank the visual viewport ${JSON.stringify(open)}`);
    assert.ok(open.host <= open.visible + 1, `${name}: the composer ends above the keyboard (host bottom ${open.host} <= visible ${open.visible})`);
    assert.ok(open.top >= 0, `${name}: the field is not pushed above the screen ${JSON.stringify(open)}`);
    assert.ok(open.field <= open.visible + 1, `${name}: the typing field itself stays above the keyboard`);
    assert.equal(open.scroll, 0, `${name}: the page itself is not scrolled`);
    // If wrapped controls cannot all fit, they remain reachable inside the
    // composer instead of extending behind the keyboard or scrolling the page.
    const controls = await page.evaluate(() => {
      const host = document.querySelector('.ui-composer-host');
      host.scrollTop = host.scrollHeight;
      const button = host.querySelector('button[type="submit"]').getBoundingClientRect();
      const result = { top: button.top, bottom: button.bottom, visible: window.visualViewport.height, scroll: window.scrollY };
      host.scrollTop = 0;
      return result;
    });
    assert.ok(controls.top >= 0 && controls.bottom <= controls.visible + 1, `${name}: send control stays reachable ${JSON.stringify(controls)}`);
    assert.equal(controls.scroll, 0, `${name}: reaching controls does not scroll the page`);
    // The conversation list button and header stay reachable at the top.
    assert.ok(await page.getByRole('button', { name: 'Conversations' }).first().isVisible(), `${name}: header still visible with keyboard`);
    // Pinch-zoom shrinks the visual viewport without a keyboard: the layout must not shrink with it.
    await page.evaluate(() => window.__keyboard(false)); await page.waitForTimeout(150);
    await page.evaluate(() => { const vv = window.visualViewport; vv.scale = 2; vv.height = Math.round(innerHeight / 2); vv.dispatchEvent(new Event('resize')); }); await page.waitForTimeout(150);
    const zoomed = await page.evaluate(() => document.querySelector('.workspace-screen').getBoundingClientRect().height);
    assert.ok(zoomed >= height - 2, `${name}: a pinch-zoomed page keeps its full layout height (${zoomed} >= ${height})`);
    await page.evaluate(() => { const vv = window.visualViewport; vv.scale = 1; vv.height = innerHeight; vv.dispatchEvent(new Event('resize')); }); await page.waitForTimeout(150);
    const back = await bottom();
    assert.ok(back.host <= back.visible + 1 && back.host >= closed.host - 2, `${name}: composer returns to the bottom when the keyboard closes ${JSON.stringify(back)}`);
    assert.deepEqual(errors, [], `${name}: no page errors`);
    await context.close();
  }
  console.log('Keyboard: the composer and send control stay reachable above the keyboard (phone, foldable, small phone, larger system text) and return when it closes.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
