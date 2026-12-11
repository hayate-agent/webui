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
// Real touch input through the DevTools protocol: the page sees genuine pointer events with pointerType "touch".
const swipe = async (cdp, from, to, steps = 8, holdMs = 12) => {
 await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] });
 for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / steps, y: from[1] + (to[1] - from[1]) * i / steps }] }); await new Promise(resolve => setTimeout(resolve, holdMs)); }
 await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};
try {
 // Phone: edge swipe opens the drawer, swipe left closes it, Back closes it, vertical movement never opens it.
 {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await page.goto(origin); await page.getByRole('button', { name: 'Conversations' }).first().waitFor();
  await page.locator('aside .workspace-stream-row').first().waitFor({ state: 'attached' });
  const open = () => page.evaluate(() => document.body.hasAttribute('data-nav-open'));
  await swipe(cdp, [4, 400], [8, 640]); await page.waitForTimeout(150);
  assert.equal(await open(), false, 'a vertical movement at the edge does not open the drawer');
  await swipe(cdp, [200, 400], [380, 405]); await page.waitForTimeout(150);
  assert.equal(await open(), false, 'a swipe in the middle of the chat does not open the drawer');
  await swipe(cdp, [4, 400], [260, 405]); await page.waitForTimeout(350);
  assert.equal(await open(), true, 'edge swipe opens the drawer');
  assert.equal(await page.locator('aside').isVisible(), true);
  assert.equal(await page.evaluate(() => document.body.hasAttribute('data-nav-dragging')), false, 'drag state is cleared');
  await swipe(cdp, [300, 400], [40, 410]); await page.waitForTimeout(350);
  assert.equal(await open(), false, 'swipe left closes the drawer');
  // Back (system gesture/button) closes an open drawer and does not leave the app.
  const before = page.url();
  await page.getByRole('button', { name: 'Conversations' }).first().click(); await page.waitForTimeout(250);
  assert.equal(await open(), true);
  await page.goBack(); await page.waitForTimeout(250);
  assert.equal(await open(), false, 'Back closes the drawer'); assert.equal(page.url(), before, 'Back stays in the app');
  // Opening and closing with the button leaves no history entry behind.
  const length = await page.evaluate(() => history.length);
  await page.getByRole('button', { name: 'Conversations' }).first().click(); await page.waitForTimeout(200);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  assert.equal(await open(), false);
  assert.equal(await page.evaluate(() => history.state?.hayateDrawer === true), false, 'closing removes the drawer history entry');
  assert.ok(await page.evaluate(() => history.length) <= length + 1);
  // Content first: no caption, no build footer, a one-line composer; the transcript gets most of the screen.
  await page.getByRole('button', { name: 'Conversations' }).first().click(); await page.waitForTimeout(250);
  await page.getByRole('button', { name: /Existing PI conversation/ }).first().click(); await page.waitForTimeout(400);
  assert.equal(await page.locator('.bui-composer-caption:visible').count(), 0, 'composer caption hidden on phones');
  assert.equal(await page.locator('.ui-app-footer:visible').count(), 0, 'version footer hidden on phones');
  const composer = await page.locator('.ui-composer-host:visible').boundingBox(), content = await page.locator('.workspace-content').boundingBox();
  assert.ok(composer.height <= 844 * 0.17, `composer is compact: ${composer.height}px`);
  assert.ok(content.height >= 844 * 0.65, `the transcript owns the screen: ${content.height}px`);
  // Touch: Return makes a new line, the send button sends; the keyboard key is labelled accordingly.
  const input = page.locator('.ui-composer-host textarea');
  assert.equal(await input.getAttribute('enterkeyhint'), 'enter');
  await input.fill('Erste Zeile'); await input.press('Enter');
  assert.equal(await input.inputValue(), 'Erste Zeile\n', 'Return on a touch keyboard adds a line instead of sending');
  const grown = await input.boundingBox(); await input.fill('a\nb\nc\nd'); const taller = await input.boundingBox();
  assert.ok(taller.height > grown.height, 'the text field grows with its content');
  await input.fill('');
  // Swipe a message to the right: reply to it.
  // Swipe a message to the right (starting on its plain text, not on a code block that scrolls sideways): reply to it.
  const spot = await page.evaluate(() => {
   for (const row of document.querySelectorAll('.workspace-content .ui-chat-message')) {
    if (!row.querySelector(':scope > .message-actions [data-message-action=reply]')) continue;
    for (const element of row.querySelectorAll('p, li, span, div')) {
     const box = element.getBoundingClientRect(); if (box.width < 80 || box.height < 8 || box.bottom > innerHeight - 200 || box.top < 80) continue;
     const x = Math.max(box.left + 10, 60), y = box.top + box.height / 2, hit = document.elementFromPoint(x, y);
     if (hit && row.contains(hit) && !hit.closest('pre, .message-actions, button, a, table, .tui-tool, .openui-block')) { row.dataset.swipeProbe = ''; return { x, y }; }
    }
   }
   return undefined;
  });
  assert.ok(spot, 'the fixture has a message with plain text and a reply action');
  await swipe(cdp, [spot.x, spot.y], [spot.x + 130, spot.y + 4]); await page.waitForTimeout(250);
  assert.equal(await page.locator('.ui-reply-bar:visible').count() > 0, true, 'swipe right on a message starts a reply');
  assert.equal(await page.locator('[data-swipe-probe]').evaluate(row => row.hasAttribute('data-swiping') || row.style.getPropertyValue('--swipe-x') !== ''), false, 'the message snaps back');
  // A vertical scroll over a message never starts a reply.
  await page.locator('.ui-reply-bar:visible button').first().click();
  await swipe(cdp, [spot.x, spot.y], [spot.x + 6, spot.y - 150]); await page.waitForTimeout(200);
  assert.equal(await page.locator('.ui-reply-bar:visible').count(), 0, 'scrolling does not reply');
  assert.deepEqual(errors, []);
  await context.close();
 }
 // Tablet (touch, portrait and landscape): content first as well, Enter still a new line, no horizontal overflow.
 for (const [width, height] of [[820, 1180], [1180, 820]]) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin); await page.getByRole('button', { name: /Existing PI conversation/ }).first().click(); await page.waitForTimeout(500);
  assert.equal(await page.locator('.bui-composer-caption:visible').count(), 0, `${width}px: caption hidden`);
  assert.equal(await page.locator('.ui-app-footer:visible').count(), 0, `${width}px: footer hidden`);
  const composer = await page.locator('.ui-composer-host:visible').boundingBox();
  assert.ok(composer.height <= height * 0.16, `${width}px: composer is compact (${composer.height}px)`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}px: no horizontal overflow`);
  const sizes = await page.locator('.bui-composer .ui-composer-toolbar > button:visible').evaluateAll(buttons => buttons.map(button => Math.min(button.offsetWidth, button.offsetHeight)));
  assert.ok(sizes.every(size => size >= 44), `${width}px: touch targets >= 44px (${sizes})`);
  assert.deepEqual(errors, []);
  await context.close();
 }
 // Desktop is unchanged: Enter sends, caption and version footer stay.
 {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(origin); await page.getByRole('button', { name: /Existing PI conversation/ }).first().click(); await page.waitForTimeout(400);
  assert.equal(await page.locator('.ui-composer-host .bui-composer-caption').isVisible(), true, 'desktop keeps the caption');
  assert.equal(await page.locator('[data-webui-version]:visible').count() > 0, true, 'desktop keeps the version');
  assert.equal(await page.locator('.ui-composer-host textarea').getAttribute('enterkeyhint'), 'send');
  await page.close();
 }
 // PWA: manifest is linked and complete enough to install, the service worker registers (secure context: localhost).
 {
  const page = await browser.newPage();
  await page.goto(origin);   // 127.0.0.1 is a secure context
  const registered = await page.evaluate(async () => { const registration = await navigator.serviceWorker.ready; return registration.active?.scriptURL ?? ''; });
  assert.match(registered, /\/sw\.js$/, 'the service worker is active');
  const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
  assert.equal(manifest.display, 'standalone'); assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'));
  await page.close();
 }
 console.log('mobile gestures, declutter and PWA ok');
} finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
