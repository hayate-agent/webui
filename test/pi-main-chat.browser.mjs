import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
// shadcn Select: open the styled list and click the option (there is no native <select> any more).
async function pickOption(page, label, option) {
 await page.getByRole('combobox', { name: label, exact: true }).click();
 await page.getByRole('option', { name: option, exact: true }).click();
}
const shownValue = async (page, label) => (await page.getByRole('combobox', { name: label, exact: true }).textContent()).trim();
const dirRequests = [];
let submitted, created, forkRequest, archived = false, setStatuses = [], aborted = false;
let added = false, renamed, rolled = false, releaseSend, delivered = false, reloadAdmittedAt = 0;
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
  if (input.action === 'pi' && input.route === '/api/pi/dirs') return out({ roots: ['/fixture'] });
  if (input.action === 'pi' && input.route?.startsWith('/api/pi/dirs?path=')) { dirRequests.push(decodeURIComponent(input.route.split('=')[1])); const at = decodeURIComponent(input.route.split('=')[1]); return out(at === '/fixture' ? { directory: '/fixture', parent: null, entries: [{ name: 'other', path: '/fixture/other' }, { name: 'project', path: '/fixture/project' }] } : { directory: at, parent: '/fixture', entries: [] }); }
  if (input.action === 'pi-chats' && input.operation === 'list') return out({ sessions: [{ id: 'chosen', name: 'Chosen PI session', cwd: '/fixture/project', owner: 'tui', chatStatus: 'unselected' }] });
  if (input.action === 'pi-chats' && input.operation === 'preview') return out({ messages: [{ role: 'user', text: 'Investigate build warnings' }, { role: 'assistant', text: 'Found the compiler issue' }] });
  if (input.action === 'pi-chats' && input.operation === 'rename') { renamed = input.name; return out({ renamed: true }); }
  if (input.action === 'pi-chats' && input.operation === 'set') { setStatuses.push(input.status); if (input.status === 'active') added = true; else archived = true; return out({ updated: true }); }
  if (capability === 'streams' && reloadAdmittedAt && Date.now() - reloadAdmittedAt < 3000) return out({ streams: [...chats, { id: 'session', title: 'Existing PI conversation', projectId: null, unavailable: true }] });
  if (capability === 'streams') return out({ streams: [...chats, ...(!archived ? [{ id: 'session', title: 'Existing PI conversation', projectId: null }] : []), ...(added ? [{ id: 'chosen', title: 'Chosen PI session', projectId: null }] : [])], features: ['pi-host-v1', 'pi-live-v1', 'standalone-chats', 'idempotent-stream-create', 'pi-chat-bindings', 'chat-fork-v1'] });
  if (input.action === 'read' && delivered) return out({ id: 'session', title: 'Existing PI conversation', messages: [{ id: 'delivered-followup', role: 'user', text: 'Continue in the same session', deliveryStatus: 'completed' }] });
  if (input.action === 'read') return out({ id: 'session', title: 'Existing PI conversation', busy: false, ...(globalThis.working ? { busy: true, activity: { text: 'Running the test suite', thinking: '', tools: {}, executions: [{ id: 'live', name: 'bash', arguments: '{"command":"npm test","timeout":60}', status: 'running' }] } } : {}), usage: input.before ? undefined : { tokens: globalThis.usedTokens ?? 90000, contextWindow: 200000, percent: (globalThis.usedTokens ?? 90000) / 2000, model: 'claude-test', thinkingLevel: 'high', totals: { input: 1200, output: 340, cacheRead: 50000, cacheWrite: 0, cost: 0.123 } }, before: input.before ? null : 'call', messages: rolled ? [{ id: 'latest', role: 'assistant', text: 'New output after context window rolled' }] : input.before ? [{ id: 'old', role: 'user', text: 'Earlier question' }] : [{ id: 'call', role: 'assistant', timestamp: '2026-11-20T10:15:00.000Z', text: 'Inspecting your project\n\n## Findings\n\n- First finding\n- Second finding\n\n```js\nconst answer = 42;\n```\n\n| Item | Status |\n| --- | --- |\n| Build | Ready |', thinking: 'Checking project dependencies first' }, { id: 'pic', role: 'user', timestamp: '2026-11-20T10:16:00.000Z', text: 'look', images: [{ mimeType: 'image/png', bytes: 20480 }] }] });
  if (input.action === 'submission-status') return out({ status: input.streamId === 'session-0' ? 'accepted' : 'unknown' });
 if (input.action === 'send' && input.text === '/reload') { reloadAdmittedAt = Date.now(); return out({ accepted: true, operation: 'reload', completion: 'reconnect-required' }); }
 if (input.action === 'send') { submitted = input; if (input.text === 'Delayed followup acknowledgement') await new Promise(resolve => { releaseSend = resolve; }); if (!input.mode) { res.statusCode = 409; return out({ error: 'PI busy: choose steer or followUp explicitly' }); } return out({ disposition: 'started', ...(input.mode === 'followUp' ? { deliveryStatus: 'follow-up-queued' } : {}) }); }
  if (input.action === 'pi' && input.route.endsWith('/abort')) { aborted = true; return out({ stopped: true }); }
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.addInitScript(() => sessionStorage.setItem('workspace.pending', JSON.stringify([['remote:null:pi-host:session', { id: 'stale-attempt', text: 'Earlier rejected message' }], ['remote:null:pi-host:session-0', { id: 'accepted-attempt', text: 'Already accepted old message' }]])));
 await page.addInitScript(() => {
   const NativeEventSource = window.EventSource;
   window.EventSource = class extends NativeEventSource { constructor(...args) { super(...args); window.workspaceEventSource = this; } };
 });
 await page.goto(origin);
 await page.waitForFunction(() => window.workspaceEventSource?.readyState === 1);
 await page.evaluate(() => window.workspaceEventSource.dispatchEvent(new Event('error')));
 await page.locator('.workspace-error').filter({ hasText: 'Workspace connection interrupted' }).waitFor();
 assert.match(await page.locator('.workspace-error').filter({ hasText: 'Workspace connection interrupted' }).getAttribute('class'), /border-destructive\/50.*text-destructive|text-destructive.*border-destructive\/50/, 'workspace error is a shadcn destructive Alert');
 assert.match(await page.locator('#error').getAttribute('class'), /border-destructive\/50/, 'global error box is a shadcn destructive Alert');
 await page.evaluate(() => window.workspaceEventSource.dispatchEvent(new Event('open')));
 assert.equal(await page.locator('.workspace-error').isVisible(), false, 'reconnection clears stale interruption alert');
 const polish = await page.request.get(`${origin}/workspace-polish.css`);
 assert.equal(polish.status(), 200, 'polish stylesheet served by dashboard');
 assert.ok((await polish.text()).includes('Design-engineering pass'));
 assert.equal(await page.locator('.workspace-screen > header').evaluate(element => getComputedStyle(element).display), 'flex', 'structural header layout applied');
 assert.equal(await page.locator('aside').evaluate(element => Math.round(element.getBoundingClientRect().width)), 288, 'redesigned desktop sidebar geometry actually applied');
 assert.equal(await page.locator('.workspace-screen h1').evaluate(element => getComputedStyle(element).fontSize), '20px', 'new title hierarchy overrides legacy typography');
 assert.equal(await page.locator('#new').evaluate(element => { const reference = document.createElement('span'); reference.style.color = 'var(--accent)'; document.body.append(reference); const matches = getComputedStyle(element).backgroundColor === getComputedStyle(reference).color; reference.remove(); return matches; }), true, 'primary new-chat action uses existing accent');
 const palette = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--accent').trim());
 assert.ok(['#266453', '#98ceaf'].includes(palette), 'existing light/dark accent palette retained');
 await page.getByRole('button', { name: /Existing PI conversation/ }).first().click();
 await page.getByText('Inspecting your project', { exact: true }).waitFor();
 const formatted = page.locator('.ui-chat-message.assistant').first();
 // Context figures like the TUI footer: tokens, cost, percent of the window, model.
 const meter = page.locator('[data-context-meter]');
 await meter.waitFor();
 const meterText = await meter.innerText();
 for (const part of ['↑1.2k', '↓340', 'R50k', '$0.123', '45.0%/200k', 'claude-test · high']) assert.ok(meterText.includes(part), `context meter shows ${part} (got ${JSON.stringify(meterText)})`);
 assert.equal(await meter.getByRole('progressbar').getAttribute('aria-valuenow'), '45');
 const fill = fraction => meter.locator('[role=progressbar] > span').evaluate(element => ({ width: element.style.width, color: getComputedStyle(element).backgroundColor }));
 const normal = await fill();
 assert.equal(normal.width, '45%');
 // Transcript: assistant text and my messages are bubbles, tool calls stay compact mono lines like PI's TUI.
 const flow = await formatted.evaluate(element => { const style = getComputedStyle(element); return { radius: style.borderRadius, border: style.borderTopWidth, background: style.backgroundColor }; });
 assert.equal(flow.border, '0px', 'a bubble has no frame');
 assert.equal(flow.radius, '18px 18px 18px 4px', 'the agent text is a bubble with the tail at the lower left');
 assert.notEqual(flow.background, 'rgba(0, 0, 0, 0)', 'the bubble is tinted from the palette');
 // The chat holds what a person reads: the gateway sends no tool calls or outputs (they are in the Agents panel).
 assert.equal(await page.locator('.tui-tool, .tui-result').count(), 0, 'no tool line or tool output in the chat');
 // PI parity: every message shows its time, a finished tool shows `Took 4.2s` in a tinted result box, images are announced.
 const times = await page.locator('time.tui-time').evaluateAll(items => items.filter(item => { const box = item.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(item).visibility === 'visible'; }).map(item => item.textContent));
 assert.ok(times.length >= 2 && times.every(text => /\d{1,2}:\d{2}/.test(text)), `messages show their time (${JSON.stringify(times)})`);
 assert.match(await page.locator('.tui-image').first().textContent(), /image\/png · 20 KB/, 'images are shown as attachments, not silently dropped');
 assert.equal(await page.locator('.ui-message-disclosure').count(), 0, 'no collapsed cards: calls and results are plain transcript lines');
 const userBlock = await page.locator('.ui-chat-message.user').first().evaluate(element => getComputedStyle(element).backgroundColor).catch(() => null);
 if (userBlock) assert.notEqual(userBlock, 'rgba(0, 0, 0, 0)', 'user message is a tinted block');
 assert.equal(await page.locator('.bui-composer').count(), 1, 'new composer surface is active');
 await formatted.getByRole('heading', { name: 'Findings', exact: true }).waitFor();
 assert.equal(await formatted.locator('li').count(), 2);
 assert.equal(await formatted.locator('table').count(), 1);
 await formatted.locator('.bui-code-block code').waitFor();
 assert.equal(await formatted.locator('.bui-code-block code').textContent(), 'const answer = 42;');
 assert.ok(await formatted.getByRole('button', { name: 'Copy code', exact: true }).isVisible(), 'actual Beautiful UI code component is interactive');
 assert.equal(await formatted.locator('h2').evaluate(element => getComputedStyle(element).fontSize), '21px', 'chat typography applies to actual markdown heading');
 const tree = page.getByRole('navigation', { name: 'Projects and streams' });
 const sidebarTitle = tree.locator('.workspace-stream-row > button:first-child').last();
 await sidebarTitle.evaluate(element => { element.textContent = 'A long session name with several lines and an-extraordinarily-long-unbroken-project-identifier'; });
 const wrapping = await sidebarTitle.evaluate(element => { const style = getComputedStyle(element); return { whiteSpace: style.whiteSpace, clamp: style.webkitLineClamp, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, rowWidth: element.parentElement.getBoundingClientRect().width }; });
 assert.equal(wrapping.whiteSpace, 'normal'); assert.equal(wrapping.clamp, '3');
 assert.ok(wrapping.height > 40 && wrapping.width < wrapping.rowWidth - 30, 'multiline sidebar title retains separate menu column');
 for (const control of await page.locator('.workspace-screen > header select:visible').all()) assert.ok((await control.boundingBox()).width <= 170, 'desktop header selects remain compact');
 await tree.evaluate(element => { element.scrollTop = 180; });
 const beforeScroll = await tree.evaluate(element => element.scrollTop);
 const refreshed = page.waitForResponse(response => response.request().postData()?.includes('"action":"read"'));
 await refreshed;
 assert.equal(await tree.evaluate(element => element.scrollTop), beforeScroll, 'background conversation refresh preserves sidebar scroll');
 assert.equal(await page.locator('dialog[open]').count(), 0, 'PI is rendered in main chat, not modal');
 // The application frame is rendered by React from shadcn components, not static markup: index.html carries no
 // frame, and the frame's buttons/inputs carry the shadcn variant classes.
 const staticHtml = await (await page.request.get(`${origin}/index.html`)).text();
 assert.ok(!/<aside|<textarea|<button/.test(staticHtml), 'index.html is an empty mount point; the frame is a React component');
 assert.equal(await page.locator('[data-shell]').count(), 1, 'frame is mounted once by the React shell');
 for (const selector of ['#new', '#send', '#rename']) assert.match(await page.locator(selector).getAttribute('class'), /inline-flex.*rounded-md/, `${selector} is a shadcn Button`);
 for (const selector of ['#search', '#input']) assert.match(await page.locator(selector).getAttribute('class'), /border-input/, `${selector} is a shadcn field`);
 // The footer under the composer shows the version of the bundle that is really served.
 const footer = await page.locator('[data-webui-version]:visible').first().innerText();
 assert.ok(await page.locator('[data-webui-version]:visible').first().evaluate(element => { const c = document.querySelector('.bui-composer').getBoundingClientRect(), f = element.getBoundingClientRect(); return f.top >= c.bottom - 1 && f.bottom <= innerHeight + 1 && f.height > 0; }), 'version footer is visible below the composer');
 const served = await (await page.request.get(`${origin}/build-info.json`)).json();
 assert.match(footer, /^WebUI \d+\.\d+\.\d+\+[a-f0-9]{7}(?:\.[a-f0-9]{12})?$/, `footer shows a version (${footer})`);
 assert.equal(footer, `WebUI ${served.version}`, 'footer equals the served build info');
 // One scroller per region: the page itself never scrolls, and a reload on a #/chat address
 // brings the open chat into view in the sidebar.
 const pageScroll = await page.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, ch: document.scrollingElement.clientHeight, iframes: document.querySelectorAll('iframe,frame').length }));
 assert.equal(pageScroll.iframes, 0, 'no frames');
 assert.ok(pageScroll.sh <= pageScroll.ch + 1, `the document itself does not scroll (${pageScroll.sh} > ${pageScroll.ch})`);
 await page.setViewportSize({ width: 1280, height: 420 });
 await page.reload(); await page.locator('.ui-chat-message').first().waitFor(); await page.waitForTimeout(500);
 const reveal = await page.evaluate(() => { const tree = document.querySelector('.workspace-tree'), row = tree.querySelector('[aria-current="true"]'); const t = tree.getBoundingClientRect(), r = row?.getBoundingClientRect(); return { found: !!row, inside: !!r && r.top >= t.top - 1 && r.bottom <= t.bottom + 1, scrollable: tree.scrollHeight > tree.clientHeight }; });
 assert.ok(reveal.found && reveal.inside, `reload on #/chat reveals the open chat in the sidebar (${JSON.stringify(reveal)})`);
 await page.setViewportSize({ width: 1280, height: 800 });
 assert.equal(await page.getByText('README contents', { exact: true }).count(), 0, 'tool output is not in the chat');
 assert.ok(await page.getByText('Checking project dependencies first').first().isVisible(), 'thinking is visible without clicking');
 rolled = true;
 await page.getByText('New output after context window rolled', { exact: true }).waitFor();
 assert.ok(await page.getByText('Inspecting your project', { exact: true }).isVisible(), 'previously displayed message stays when latest page changes');
 assert.ok(await page.getByText('Checking project dependencies first', { exact: true }).isVisible(), 'thinking expansion survives refresh');
 assert.equal(await page.getByText('README contents', { exact: true }).count(), 0, 'tool output stays out of the chat after a refresh');
 rolled = false;
 const earlierButton = page.getByRole('button', { name: 'Load earlier messages', exact: true });
 if (await earlierButton.isVisible()) await earlierButton.click();
 await page.locator('.history-viewport').evaluate(element => { const scroller = element.parentElement; scroller.scrollTop = 0; scroller.dispatchEvent(new Event('scroll')); });
 await page.getByText('Earlier question', { exact: true }).waitFor();
 const editor = page.getByLabel('Next project step');
 await editor.fill('Draft for existing session');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.waitForFunction(() => document.querySelector('textarea[aria-label="Next project step"]').value === '');
 assert.equal(submitted.text, 'Draft for existing session', 'new draft replaces stale pending without sending old text');
 assert.equal(await page.getByRole('dialog').count(), 0, 'no reconciliation modal blocks new work');
 await editor.fill('Draft for existing session');
 await page.getByRole('button', { name: 'PI session 0', exact: true }).click();
 assert.equal(await editor.inputValue(), '', 'another chat starts without leaked draft');
 await editor.fill('Separate draft for session zero');
 const reconciledSend = page.waitForResponse(response => response.request().postData()?.includes('Separate draft for session zero'));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); await reconciledSend;
 assert.equal(submitted.text, 'Separate draft for session zero', 'accepted old attempt does not block different new work');
 await editor.fill('Separate draft for session zero');
 await page.getByRole('button', { name: 'Existing PI conversation', exact: true }).click();
 assert.equal(await editor.inputValue(), 'Draft for existing session');
 await page.getByRole('button', { name: 'PI session 0', exact: true }).click();
 assert.equal(await editor.inputValue(), 'Separate draft for session zero');
 globalThis.working = true;
 await page.getByRole('button', { name: 'Existing PI conversation', exact: true }).click();
 assert.equal(await shownValue(page, 'PI delivery mode'), 'Steer current work', 'steering is the default while working');
 await pickOption(page, 'PI delivery mode', 'Follow up');
 await page.getByLabel('Next project step').fill('Continue in the same session');
 const sent = page.waitForResponse(response => response.request().postData()?.includes('Continue in the same session'));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); await sent;
 assert.equal(submitted.streamId, 'session'); assert.equal(submitted.mode, 'followUp');
 await page.getByText('Continue in the same session', { exact: true }).waitFor();
 const followupRow = page.getByRole('article').filter({ hasText: 'Continue in the same session' });
 // The HTTP response can arrive before the client applies its acknowledgement.
 await followupRow.getByRole('img', { name: 'Follow-up wartet auf Zustellung' }).waitFor();
 assert.equal(await editor.inputValue(), '', 'successful send clears only submitted draft');
 // Chronology + TUI look: the queued message comes AFTER the running bash output, whose command is not JSON.
 await page.getByText('Running the test suite').waitFor({ timeout: 8000 });
 const styles = await page.evaluate(() => {
  const live = [...document.querySelectorAll('article')].find(row => row.textContent.includes('Running the test suite'));
  const saved = document.querySelector('article[data-message-id="call"]');
  const style = row => { const s = getComputedStyle(row); return { background: s.backgroundColor, padding: s.padding, radius: s.borderRadius, maxWidth: s.maxWidth, fontSize: s.fontSize }; };
  return { live: style(live), saved: style(saved), liveBubble: live.classList.contains('bubble') };
 });
 assert.equal(styles.liveBubble, true, 'live output uses the same bubble as saved assistant text');
 assert.deepEqual(styles.live, styles.saved, 'live and saved assistant messages have identical visual styling');
 const order = await page.evaluate(() => { const rows = [...document.querySelectorAll('article, .message')]; const at = pattern => rows.findIndex(row => pattern.test(row.textContent)); return { live: at(/Running the test suite/), queued: at(/Continue in the same session/), tool: document.querySelectorAll('.tui-tool').length, json: rows.some(row => /"command"/.test(row.textContent)) }; });
 assert.ok(order.live >= 0 && order.queued > order.live && order.tool === 0, `queued message follows the live text and no tool line is drawn ${JSON.stringify(order)}`);
 assert.equal(order.json, false, 'no tool JSON in the chat');
 globalThis.working = false;
 // /reload: admitted is not finished. The notice shows while PI reconnects and ends by itself when the chat is back.
 delivered = true;
 await page.getByLabel('Next project step').fill('/reload');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 const reloadNotice = page.getByRole('alert').filter({ hasText: 'Reload läuft' });
 await reloadNotice.waitFor({ timeout: 5000 });
 assert.equal(await page.getByText('Abschluss erst nach Wiederverbindung').count(), 0, 'the old "confirmed after reconnect" text is gone');
 await reloadNotice.waitFor({ state: 'hidden', timeout: 20000 });
 assert.equal(await page.getByRole('alert').filter({ hasText: 'Reload' }).count(), 0, 'no reload notice stays once PI is back');

 await followupRow.getByRole('img', { name: 'Der Agent meldet die Verarbeitung als abgeschlossen' }).waitFor();
 assert.equal(await followupRow.locator('[data-message-status]').count(), 1, 'completion replaces the queue badge');
 assert.equal(await page.getByText('Continue in the same session', { exact: true }).count(), 1, 'native history replaces queued bubble without duplicate');
 delivered = false;
 await editor.fill('Delayed followup acknowledgement');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.waitForTimeout(100);
 assert.equal(typeof releaseSend, 'function');
 const uncertain = page.getByRole('article').filter({ hasText: 'Delayed followup acknowledgement' });
 await uncertain.getByRole('img', { name: 'Wird gesendet', exact: true }).waitFor();
 assert.equal(await page.getByText('Delayed followup acknowledgement', { exact: true }).count(), 1, 'message is visible before delayed transport acknowledgement');
 await page.getByRole('button', { name: 'PI session 0', exact: true }).click();
 await editor.fill('New draft while another send completes');
 const delayedResponse = page.waitForResponse(response => response.request().postData()?.includes('Delayed followup acknowledgement'));
 releaseSend(); await delayedResponse;
 assert.equal(await editor.inputValue(), 'New draft while another send completes', 'late acknowledgement cannot clear different chat draft');
 await page.getByRole('button', { name: 'Existing PI conversation', exact: true }).click();
 assert.equal(await editor.inputValue(), '', 'acknowledged outgoing chat draft cleared while away');
 await page.getByRole('button', { name: 'PI session 0', exact: true }).click();
 assert.equal(await editor.inputValue(), 'New draft while another send completes');
 await page.getByRole('button', { name: 'Existing PI conversation', exact: true }).click();
 const stopped = page.waitForResponse(response => response.request().postData()?.includes('/abort'));
 await page.getByRole('button', { name: 'Stop PI', exact: true }).click(); await stopped; assert.equal(aborted, true);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 await pickOption(page, 'Active agent', 'My PI host');
 await page.getByLabel('Next project step').fill('Start a new PI conversation');
 let nativePrompt = false; page.on('dialog', dialog => { nativePrompt = true; void dialog.dismiss(); });
 // Folder selection is optional: choose explicitly before sending, never as
 // a side effect of Send (the ordinary default-cwd path has its own coverage).
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
 const folders = page.getByRole('dialog', { name: 'Choose working directory' });
 await folders.getByRole('button', { name: 'project/', exact: true }).click();
 await folders.locator('.dir-picker-current', { hasText: '/fixture/project' }).waitFor();
 await folders.getByRole('button', { name: 'Use this folder', exact: true }).click();
 const createResponse = page.waitForResponse(response => response.request().postData()?.includes('"action":"create"'));
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click(); await createResponse;
 assert.equal(nativePrompt, false); assert.deepEqual(dirRequests, ['/fixture', '/fixture/project']);
 assert.equal(created.cwd, '/fixture/project'); assert.ok(created.idempotencyKey);
 // Rename from the conversation's own menu: PI hosts rename through the native session name.
 renamed = undefined;
 await page.getByRole('button', { name: 'Settings for Existing PI conversation', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Rename chat', exact: true }).click();
 await page.getByLabel('Chat name', { exact: true }).fill('Renamed from chat menu');
 await page.getByRole('button', { name: 'Save', exact: true }).click();
 await page.waitForFunction(() => true); for (let i = 0; i < 50 && renamed !== 'Renamed from chat menu'; i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(renamed, 'Renamed from chat menu', 'chat menu renames the native PI session');
 renamed = undefined;
 await page.getByRole('button', { name: 'Settings for Existing PI conversation', exact: true }).click();
 // "Close chat" hides the chat from the list: it asks first; cancelling changes nothing, confirming sets it.
 await page.getByRole('menuitem', { name: 'Close chat', exact: true }).click();
 const closeAsk = page.getByRole('dialog', { name: 'Close chat' }); await closeAsk.waitFor();
 await closeAsk.getByRole('button', { name: 'Cancel', exact: true }).click(); await closeAsk.waitFor({ state: 'hidden' });
 assert.deepEqual(setStatuses, [], 'cancelling "Close chat" changes nothing');
 assert.ok(await page.getByRole('button', { name: /Existing PI conversation/ }).first().isVisible(), 'the chat is still listed');
 await page.getByRole('button', { name: 'Settings for Existing PI conversation', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Archive chat', exact: true }).click();
 await page.getByRole('button', { name: /Existing PI conversation/ }).first().waitFor({ state: 'hidden' });
 assert.equal(archived, true);
 assert.equal(await page.getByRole('button', { name: 'Select PI sessions…', exact: true }).count(), 0, 'no standalone session-picker button');
 await page.getByRole('button', { name: 'Actions for agent My PI host', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Select PI sessions…', exact: true }).click();
 const picker = page.getByRole('dialog');
 await picker.getByLabel('Search PI sessions').waitFor();
 await page.keyboard.press('Escape');
 await picker.waitFor({ state: 'hidden' });
 await page.getByRole('button', { name: 'Actions for agent My PI host', exact: true }).click();
 await page.getByRole('menuitem', { name: 'Select PI sessions…', exact: true }).click();
 await picker.getByLabel('Search PI sessions').waitFor();
 await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search PI sessions');
 await picker.getByText(/Found the compiler issue/).waitFor();
 await picker.getByLabel('Search PI sessions').fill('does-not-exist');
 assert.equal(await picker.getByRole('button', { name: 'Open as chat', exact: true }).isVisible(), false);
 await picker.getByLabel('Search PI sessions').fill('compiler');
 await picker.getByRole('button', { name: 'Open as chat', exact: true }).waitFor();
 await picker.getByRole('button', { name: 'Rename session', exact: true }).click();
 const renameDialog = page.getByRole('dialog', { name: 'Rename session', exact: true });
 for (const box of await renameDialog.locator('.workspace-error').all()) assert.equal(await box.isVisible(), false, 'an empty error line in a dialog stays invisible until an error exists');
 // Controls built imperatively inside dialogs and the header pickers carry the shadcn field/button classes.
 assert.match(await renameDialog.getByLabel('Session name', { exact: true }).getAttribute('class'), /border-input.*rounded-md|rounded-md.*border-input/, 'dialog field is a shadcn Input');
 const shadcnInput = await page.locator('#search').getAttribute('class');
 for (const token of shadcnInput.split(' ').filter(t => /^(h-9|rounded-md|border-input|shadow-sm)$/.test(t))) assert.ok((await renameDialog.getByLabel('Session name', { exact: true }).getAttribute('class')).split(' ').includes(token), `dialog field shares shadcn Input class ${token}`);
 assert.match(await renameDialog.getByRole('button', { name: 'Save', exact: true }).getAttribute('class'), /bg-primary/, 'dialog submit is a shadcn primary Button');
 assert.match(await page.getByRole('combobox', { name: 'Active agent', exact: true, includeHidden: true }).getAttribute('class'), /border-input/, 'agent picker is a shadcn field');
 for (const label of ['Active agent', 'Chat project']) { const select = page.getByRole('combobox', { name: label, exact: true, includeHidden: true }); assert.match(await select.getAttribute('class'), /ui-select-trigger/, `${label} is a shadcn Select`); assert.equal(await select.locator('svg').count(), 1, `${label} shows the select chevron`); }
 assert.equal(await page.locator('.ui-composer select').count(), 0, 'composer delivery picker is a shadcn Select, not a native select');
 await renameDialog.getByLabel('Session name', { exact: true }).fill('Compiler investigation');
 await renameDialog.getByRole('button', { name: 'Save', exact: true }).click();
 await picker.getByRole('heading', { name: 'Compiler investigation', exact: true }).waitFor();
 assert.equal(renamed, 'Compiler investigation');
 await picker.getByRole('button', { name: 'Open as chat', exact: true }).click();
 assert.equal(added, true);
 await page.getByRole('button', { name: /Chosen PI session/ }).first().waitFor();
 await page.getByRole('button', { name: 'Settings for Chosen PI session', exact: true }).click();
 const menuClass = await page.getByRole('menu').getAttribute('class');
 assert.match(menuClass, /rounded-md.*border-line.*shadow-md/, 'action menu is the shadcn menu content');
 assert.match(await page.getByRole('menuitem', { name: 'Fork chat', exact: true }).getAttribute('class'), /data-\[highlighted\]:bg-accent/, 'action menu items are shadcn menu items');
 await page.getByRole('menuitem', { name: 'Fork chat', exact: true }).click();
 await page.waitForFunction(() => document.querySelector('.workspace-screen h1')?.textContent === 'Chosen PI session · Fork');
 assert.equal(forkRequest.streamId, 'chosen'); assert.match(forkRequest.idempotencyKey, /^[a-f0-9-]{36}$/);
 assert.ok(await page.getByRole('button', { name: 'Chosen PI session', exact: true }).isVisible(), 'source chat remains available after fork');
 await page.screenshot({ path: '/tmp/hayate-main-chat-desktop.png' });
 await page.setViewportSize({ width: 390, height: 844 });
 assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'main PI chat fits mobile viewport');
 assert.ok(await page.getByLabel('Next project step').isVisible(), 'mobile composer remains reachable');
 const composerBounds = await page.locator('.ui-composer').boundingBox();
 assert.ok(composerBounds.y >= 0 && composerBounds.y + composerBounds.height <= 844, 'whole composer including send controls fits mobile screen');
 const sendBounds = await page.getByRole('button', { name: 'Send ↑', exact: true }).boundingBox();
 assert.ok(sendBounds.x >= 0 && sendBounds.x + sendBounds.width <= 390 && sendBounds.y + sendBounds.height <= 844, 'send action is on screen without page scrolling');
 assert.equal(await page.locator('.workspace-screen h1').evaluate(element => getComputedStyle(element).fontSize), '17px', 'mobile title hierarchy applies (compact iOS-style nav title)');
 await page.screenshot({ path: '/tmp/hayate-main-chat-mobile.png' });
 assert.deepEqual(errors, []);
 console.log('PI main chat: existing session, earlier messages, no tool lines, steer and stop passed without modal');
} finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
