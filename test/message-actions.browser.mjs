import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';

// Messenger-style actions beside every message: Reply quotes it in the composer, Forward continues in a new chat, Delete removes it and everything after.
const t0 = Date.parse('2026-12-02T10:00:00Z');
const stamp = seconds => new Date(t0 + seconds * 1000).toISOString();
const FEATURES = (process.env.FEATURES ?? 'pi-host-v1,pi-live-v1').split(',');
const history = [{ id: 'u0', role: 'user', text: 'Start the job', timestamp: stamp(0), order: t0 }, { id: 'a0', role: 'assistant', text: 'Working on it\nsecond line', timestamp: stamp(1), order: t0 + 1000 },
  { id: 'a1', role: 'assistant', text: '', thinking: 'Let me think about it', timestamp: stamp(2), order: t0 + 2000 }, { id: 'u1', role: 'user', text: 'Thanks **bold** and _italic_\n\n- first\n- second\n\n```openui\nroot = Stack([])\n```\n\n```hayate-app\nexport default () => null\n```', timestamp: stamp(3), order: t0 + 3000 }];
const clients = new Set(), sent = []; let seq = 0;
let catalog = [{ name: 'compact', description: 'Compact this chat' }, { name: 'config' }];
const envelope = (kind, data) => ({ v: 1, epoch: 'e1', session: 'chat', seq: ++seq, kind, data });
const push = (kind, data) => { if (kind === 'entry.appended') history.push(data.message); const frame = { type: 'event', agentId: 'peer', envelope: envelope(kind, data) }; for (const client of clients) client.send(JSON.stringify(frame)); };
const backend = createServer(async (req, res) => {
 const url = new URL(req.url, 'http://fixture'); const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
 if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
 if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-stream-v1': 1 });
 if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
 if (url.pathname === '/api/workspace/agents') return json({ agents: [{ id: 'peer', name: 'Remote PI' }] });
 if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
 if (url.pathname === '/api/workspace/agents/peer/read') {
  const input = JSON.parse(url.searchParams.get('input'));
  if (url.searchParams.get('capability') === 'projects') return json({ projects: [] });
  if (input.action === 'list') return json({ streams: [{ id: 'chat', title: 'Action chat', projectId: null }], features: FEATURES });
  if (input.action === 'changes') return json({ epoch: 'e1', events: [] });
  if (input.action === 'slash-commands') { res.setHeader('Cache-Control', 'no-store'); return json({ commands: input.streamId === 'chat' ? catalog : [] }); }
  if (input.streamId === 'forked') return json({ id: 'forked', title: 'Action chat · Fork', busy: false, messages: history.slice(0, 2), stream: { epoch: 'e1', session: 'forked', seq } });
  return json({ id: 'chat', title: 'Action chat', busy: false, messages: history, stream: { epoch: 'e1', session: 'chat', seq } });
 }
 if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; try { const body = JSON.parse(raw); sent.push(body.input);
  if (body.input?.action === 'fork') return json({ id: 'forked', title: 'Action chat · Fork', text: '' });
  if (body.input?.action === 'react') { const m = history.find(x => x.id === body.input.messageId); const own = (m.reactions ?? []).filter(r => r.emoji !== body.input.emoji); m.reactions = body.input.remove ? own : [...own, { emoji: body.input.emoji, by: 'operator', at: 1 }]; return json({ reacted: true, changed: true, reactions: m.reactions }); }
  if (body.input?.action === 'rewind') { const at = history.findIndex(m => m.id === body.input.entryId); if (at >= 0) history.splice(at); return json({ rewound: true }); } } catch {} return json({ accepted: true }); }
 res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => { clients.add(ws); ws.once('close', () => clients.delete(ws)); }));
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
 const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Action chat', exact: true }).first().click(); await page.locator('.workspace-content article.message').filter({ hasText: 'Thanks' }).first().waitFor();
 const row = text => page.locator('.workspace-content article.message').filter({ hasText: text }).first();
 // Opacity eases over 120 ms: read it once it has settled on the wanted end value (or give the last value after 2 s).
 const opacityOf = async (locator, want) => { await locator.evaluate((node, want) => new Promise(done => { const start = Date.now(), check = () => (getComputedStyle(node).opacity === want || Date.now() - start > 2000) ? done() : setTimeout(check, 30); check(); }), want); return locator.evaluate(node => getComputedStyle(node).opacity); };
 const names = async text => row(text).locator('[data-message-action]').evaluateAll(nodes => nodes.map(node => node.dataset.messageAction));
 const withReact = list => FEATURES.includes('reactions-v1') ? [list[0], 'react', ...list.slice(1)] : list;
 const wanted1 = FEATURES.includes('fork-at-message-v1') ? FEATURES.includes('rewind-from-message-v1') ? ['reply', 'forward', 'copy', 'delete'] : ['reply', 'forward', 'copy'] : FEATURES.includes('rewind-from-message-v1') ? ['reply', 'copy', 'delete'] : ['reply', 'copy'];
 const wanted = withReact(wanted1);
 for (const text of ['Working on it', 'Let me think about it']) assert.deepEqual(await names(text), wanted, `${text}: actions on every agent message kind`);
 for (const text of ['Start the job', 'Thanks']) assert.deepEqual(await names(text), wanted1, `${text}: my own messages get no emoji`);
 // hidden until hover, visible on hover
 const bar = row('Working on it').locator('.message-actions');
 assert.equal(await bar.evaluate(node => getComputedStyle(node).opacity), '0', 'quiet while not hovered');
 await row('Working on it').hover(); await bar.evaluate(node => new Promise(done => { const check = () => getComputedStyle(node).opacity === '1' ? done() : setTimeout(check, 30); check(); })).catch(() => {});
 assert.equal(await bar.evaluate(node => getComputedStyle(node).opacity), '1', 'visible on hover');
 const icon = await row('Working on it').locator('.message-action-reply svg').boundingBox();
 assert.ok(icon.width >= 13 && icon.height >= 13, `the icon is drawn, not squeezed ${JSON.stringify(icon)}`);
 const box = await row('Working on it').locator('[data-message-action=reply]').boundingBox();
 assert.ok(box.width >= 30 && box.height >= 30 && box.width <= 36, `easy to hit (a finger or a touchpad), still an icon ${JSON.stringify(box)}`);
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
 // Reply: the WHOLE message is a set-off bar above the field, never text inside it; what was typed stays
 const editor = page.getByRole('textbox').first();
 assert.equal(await row('Thanks').locator('strong').textContent(), 'bold');
 assert.equal(await row('Thanks').locator('em').textContent(), 'italic');
 assert.equal(await row('Thanks').locator('li').count(), 2);
 assert.equal(await row('Thanks').locator('.bui-code-block').count(), 2, 'user fences stay code');
 assert.equal(await row('Thanks').locator('.agent-app').count(), 0);
 await editor.fill('/co');
 await page.getByRole('option', { name: '/compact Compact this chat' }).waitFor();
 await editor.press('ArrowDown'); await editor.press('Enter');
 assert.equal(await editor.inputValue(), '/config ');
 assert.equal(sent.length, 0, 'accepting a suggestion does not send');
 await editor.fill('/co'); await page.getByRole('option', { name: '/compact Compact this chat' }).waitFor(); await editor.press('Escape');
 // Escape closes the list; on a slow machine the list is redrawn once more after the key, so wait for it to be gone instead of counting at once.
 await page.getByRole('listbox', { name: 'Slash commands' }).waitFor({ state: 'detached', timeout: 5000 });
 assert.equal(await page.getByRole('listbox', { name: 'Slash commands' }).count(), 0);
 catalog = [{ name: 'skill:example', kind: 'skill', description: 'An example' }];
 // Clear the old query before reopening (focus alone refreshes the old token).
 await editor.fill(''); await editor.blur(); await editor.fill('/');
 const skillOption = page.getByRole('option').filter({ has: page.locator('code', { hasText: '/skill:example' }) });
 await skillOption.waitFor();
 assert.match(await skillOption.textContent(), /Skill.*An example/);
 assert.equal(await page.getByRole('option', { name: /compact|config/ }).count(), 0);
 await editor.press('Tab');
 assert.equal(await editor.inputValue(), '/skill:example ');
 assert.equal(sent.length, 0);
 await editor.fill('My note');
 await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=reply]').click();
 const replyBar = page.locator('.ui-reply-bar');
 assert.equal(await replyBar.isVisible(), true, 'a bar above the field shows what is answered');
 assert.equal(await replyBar.locator('.ui-reply-bar-text').textContent(), 'Working on it\nsecond line', 'the whole message, not a part');
 assert.equal(await editor.inputValue(), 'My note', 'nothing is copied into the field');
 assert.equal(await editor.evaluate(node => document.activeElement === node), true, 'the cursor is in the composer');
 assert.equal(sent.length, 0, 'Reply sends nothing');
 await row('Let me think about it').hover(); await row('Let me think about it').locator('[data-message-action=reply]').click();
 assert.equal(await replyBar.locator('.ui-reply-bar-text').textContent(), 'Let me think about it', 'a thinking block is quoted by its thinking; a new Reply replaces the old target');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, '-reply.png') });
 // the bar belongs to this chat's draft and can be dismissed
 await page.getByRole('button', { name: 'Cancel reply' }).click();
 assert.equal(await replyBar.isVisible(), false); assert.equal(await editor.inputValue(), 'My note');
 // sending: the whole quote goes to the agent in front of what was typed; the sent message shows the bar again
 await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=reply]').click();
 await editor.fill('Yes please'); await page.locator('.bui-composer button[type=submit]').click();
 await page.waitForFunction(() => document.querySelector('.bui-composer textarea').value === '');
 const sentMessage = sent.find(item => item.action === 'send'); assert.ok(sentMessage, 'the message was sent');
 assert.equal(sentMessage.text, '> Working on it\n> second line\n\nYes please');
 assert.equal(await replyBar.isVisible(), false, 'the bar is gone after sending');
 const sentRow = page.locator('.workspace-content article.message').filter({ has: page.getByText('Yes please', { exact: true }) });
 // The chat may rerender after the composer clears. Wait for the quote in this
 // message, not for any quote in the page followed by a separate global lookup.
 const sentQuote = sentRow.locator('.message-quote');
 await sentQuote.waitFor({ state: 'visible' });
 // A visible node can be detached between locator resolution and layout.
 // Re-resolve the exact message on each frame and measure in the same DOM turn.
 const quoteWidth = await page.waitForFunction(() => {
   const row = [...document.querySelectorAll('.workspace-content article.message')]
     .find(article => [...article.querySelectorAll('p')].some(p => p.textContent === 'Yes please'));
   const width = row?.querySelector('.message-quote')?.getBoundingClientRect().width;
   return width > 60 && width;
 }, undefined, { timeout: 5000 });
 assert.ok(await quoteWidth.jsonValue() > 60, 'the sent message shows the quote as a bar');
 await quoteWidth.dispose();
 assert.equal(await sentRow.locator('p').last().textContent(), 'Yes please');
 if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, '-sent.png') });
 sent.length = 0;
 await editor.fill('');
 // Copy: the whole text of the message on the clipboard, also while the agent is running and events keep arriving (the reported case).
 const clip = () => page.evaluate(() => navigator.clipboard.readText());
 await page.evaluate(() => navigator.clipboard.writeText('before'));
 await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Working on it\nsecond line'));
 assert.equal(await clip(), 'Working on it\nsecond line', 'the full text, line break included, no quote marks');
 assert.equal(await row('Working on it').locator('[data-message-action=copy]').getAttribute('data-done'), 'true', 'the icon confirms (check mark)');
 assert.equal(await editor.inputValue(), '', 'Copy does not touch the composer');
 assert.equal(sent.length, 0, 'Copy sends nothing');
 await row('Let me think about it').hover(); await row('Let me think about it').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Let me think about it'));
 // A Hayate preview stays at the position of its first token, after accepted inputs become durable.
 const liveAt = t0 + 5000;
 push('text.delta', { delta: 'Chronology preview', at: liveAt });
 await row('Chronology preview').locator('time').waitFor();
 await row('Chronology preview').hover(); await row('Chronology preview').locator('[data-message-action=reply]').click();
 assert.equal(await replyBar.locator('.ui-reply-bar-text').textContent(), 'Chronology preview');
 assert.equal(await row('Chronology preview').locator('[data-message-action=rewind], [data-message-action=react]').count(), 0);
 await page.getByRole('button', { name: 'Cancel reply' }).click();
 const timeline = () => page.locator('[data-message-id]').evaluateAll(rows => rows.map(row => row.dataset.messageId));
 for (const [index, id] of ['newer-one', 'newer-two'].entries()) {
  push('entry.appended', { message: { id, role: 'user', text: id, at: liveAt + index + 1 } });
  await row(id).waitFor();
  const ids = await timeline();
  assert.ok(ids.includes('live-answer') && ids.indexOf('live-answer') < ids.indexOf(id));
 }
 push('text.delta', { delta: ' keeps streaming', at: liveAt });
 await page.getByText('Chronology preview keeps streaming', { exact: true }).waitFor();
 push('entry.appended', { message: { id: 'chronology-final', role: 'assistant', text: 'Chronology preview keeps streaming', at: liveAt + 3, order: liveAt } });
 await page.locator('[data-message-id=chronology-final] time').waitFor();
 const finalRows = await timeline();
 assert.ok(!finalRows.includes('live-answer') && finalRows.indexOf('chronology-final') < finalRows.indexOf('newer-one'));
 await row('Chronology preview').hover(); await row('Chronology preview').locator('[data-message-action=reply]').click();
 assert.equal(await replyBar.locator('.ui-reply-bar-text').textContent(), 'Chronology preview keeps streaming');
 await page.getByRole('button', { name: 'Cancel reply' }).click();
 // The agent works: the turn is busy and new rows arrive every 150 ms while the operator hovers and clicks.
 push('turn.status', { busy: true });
 let tick = 0; const stream = setInterval(() => push('entry.appended', { message: { id: `busy-${++tick}`, role: 'assistant', text: `Busy output ${tick}`, timestamp: new Date().toISOString(), order: Date.now() } }), 150);
 try {
  await page.getByText('Busy output 2', { exact: true }).waitFor();
  const target = row('Thanks'); await target.hover();
  await target.locator('[data-message-action=copy]').hover();
  // Streaming must not detach the hovered row or scroll its controls away.
  await target.evaluate(node => {
   window.__actionRow = node;
   window.__actionRowDetached = false;
   window.__actionObserver = new MutationObserver(records => {
    if (records.some(record => [...record.removedNodes].some(removed => removed === node || removed.contains?.(node)))) window.__actionRowDetached = true;
   });
   window.__actionObserver.observe(node.parentNode, { childList: true });
  });
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__actionRowDetached), false, 'live updates keep the hovered row mounted');
  await target.locator('[data-message-action=copy]').click();
  await page.evaluate(() => window.__actionObserver.disconnect());
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Thanks'));
  const live = row('Busy output 3'); await live.hover(); await live.locator('[data-message-action=copy]').click();
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text === 'Busy output 3'));
 } finally { clearInterval(stream); push('turn.status', { busy: false }); }
 // Without the Clipboard API (plain http, refused permission) the old way still copies.
 await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('refused')), readText: () => Promise.resolve('') }, configurable: true }); window.__copied = undefined; document.addEventListener('copy', event => { window.__copied = document.getSelection().toString(); }, true); });
 await row('Start the job').hover(); await row('Start the job').locator('[data-message-action=copy]').click();
 await page.waitForFunction(() => window.__copied === 'Start the job');
 assert.equal(await row('Start the job').locator('[data-message-action=copy]').getAttribute('data-done'), 'true', 'the fallback confirms too');
 assert.equal(await page.locator('.clipboard-holder').count(), 0, 'the helper field is gone again');
 if (wanted.includes('forward')) {
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=forward]').click();
  await page.waitForFunction(() => document.querySelector('.workspace-content')?.textContent.includes('Working on it') && !document.querySelector('.workspace-content')?.textContent.includes('Thanks'));
  const fork = sent.find(item => item.action === 'fork'); assert.ok(fork, 'a fork was requested'); assert.equal(fork.entryId, 'a0'); assert.equal(fork.at, true, 'up to and including this message'); assert.equal(fork.streamId, 'chat');
  assert.equal(await page.getByRole('textbox').first().evaluate(node => document.activeElement === node), true, 'the composer of the new chat has the cursor');
  await page.getByRole('button', { name: 'Action chat', exact: true }).first().click(); await page.locator('.workspace-content article.message').filter({ hasText: 'Thanks' }).first().waitFor();
 }
 if (wanted.includes('delete')) {
  await row('Thanks').hover(); await row('Thanks').locator('[data-message-action=delete]').click();
  await page.getByRole('dialog').waitFor(); assert.equal(sent.some(item => item.action === 'rewind'), false, 'nothing is deleted before the operator confirms');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(sent.some(item => item.action === 'rewind'), false, 'cancel deletes nothing');
  await row('Thanks').hover(); await row('Thanks').locator('[data-message-action=delete]').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.workspace-content')?.textContent.includes('Thanks'));
  const rewind = sent.find(item => item.action === 'rewind'); assert.equal(rewind.entryId, 'u1'); assert.equal(rewind.streamId, 'chat');
  assert.equal(await page.getByText('Let me think about it').count() > 0, true, 'what came before stays');
 }
 if (wanted.includes('react')) {
  // The icon is there, a picker opens beside the message, the choice hangs on THAT message and goes to the agent.
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=react]').click();
  const picker = row('Working on it').locator('.reaction-picker'); await picker.waitFor();
  { const p = await picker.boundingBox(), b = await row('Working on it').locator('.message-actions').boundingBox(), m = await row('Working on it').boundingBox();
    assert.ok(p.x >= m.x + m.width - 1 && Math.abs(p.x - b.x) <= 6, `the picker opens at the action bar, beside the bubble ${JSON.stringify({ p, b, m })}`);
    assert.ok(p.y + p.height <= b.y + 2, `directly above the bar, not below the bubble ${JSON.stringify({ p, b })}`);
    assert.ok(p.y + p.height < m.y + m.height, 'not at the bottom edge under the message'); }
  assert.deepEqual(await picker.locator('[data-reaction-choice]').evaluateAll(n => n.map(x => x.dataset.reactionChoice)), ['👍', '❤️', '😂', '😮', '😢', '🤔', '🙏', '🔥']);
  await page.keyboard.press('Escape'); assert.equal(await picker.count(), 0, 'Escape closes the picker');
  assert.equal(sent.some(item => item.action === 'react'), false, 'opening the picker sends nothing');
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=react]').click();
  await row('Working on it').locator('[data-reaction-choice="🤔"]').click();
  await page.waitForFunction(() => document.querySelector('[data-message-id="a0"] [data-message-reaction]'));
  const reacted = sent.find(item => item.action === 'react'); assert.deepEqual({ ...reacted }, { action: 'react', streamId: 'chat', messageId: 'a0', emoji: '🤔' }, 'one request: which chat, which message, which emoji');
  assert.deepEqual(await row('Working on it').locator('[data-message-reaction]').evaluateAll(n => n.map(x => x.dataset.messageReaction)), ['🤔']);
  assert.equal(await row('Start the job').locator('[data-message-reaction]').count(), 0, 'it hangs on that message only');
  // geometry: the emoji sits on the upper edge of its own bubble
  const bubble = await row('Working on it').boundingBox(), chip = await row('Working on it').locator('[data-message-reaction]').boundingBox();
  assert.ok(chip.y < bubble.y + 8 && chip.y + chip.height > bubble.y - 20 && chip.x >= bubble.x && chip.x + chip.width <= bubble.x + bubble.width + 1, `emoji on the bubble edge ${JSON.stringify({ chip, bubble })}`);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, '-react.png') });
  // the second emoji stacks; a click on a chip takes THAT emoji back
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=react]').click();
  assert.equal(await row('Working on it').locator('[data-reaction-choice="🤔"]').getAttribute('aria-checked'), 'true', 'the picker shows what is already set');
  await row('Working on it').locator('[data-reaction-choice="👍"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-message-id="a0"] [data-message-reaction]').length === 2);
  await row('Working on it').locator('[data-message-reaction="🤔"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-message-id="a0"] [data-message-reaction]').length === 1);
  const removed = sent.filter(item => item.action === 'react').at(-1); assert.equal(removed.remove, true); assert.equal(removed.emoji, '🤔');
  // a click on the emoji that is picked again in the picker also removes it
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=react]').click();
  await row('Working on it').locator('[data-reaction-choice="👍"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-message-id="a0"] [data-message-reaction]'));
  // bubbles: mine on the right, the agent's on the left, the action bar beside the bubble
  const mine = await row('Start the job').boundingBox(), theirs = await row('Working on it').boundingBox(), lane = await page.locator('.workspace-content').boundingBox();
  assert.ok(mine.x + mine.width > theirs.x + theirs.width + 20, `my bubble is on the right ${JSON.stringify({ mine, theirs })}`);
  assert.ok(theirs.x < lane.x + lane.width / 2, 'the agent bubble starts on the left');
  await row('Working on it').hover(); await page.waitForTimeout(200);
  const bar = await row('Working on it').locator('.message-actions').boundingBox();
  assert.ok(Math.abs(bar.y + bar.height - (theirs.y + theirs.height)) <= 4 && bar.y + bar.height / 2 > theirs.y + theirs.height / 2, `the bar sits at the BOTTOM of the bubble, not in its middle ${JSON.stringify({ bar, theirs })}`);
  assert.ok(bar.x >= theirs.x + theirs.width - 1, `the bar is beside the agent bubble ${JSON.stringify({ bar, theirs })}`);
  await row('Start the job').hover(); await page.waitForTimeout(200);
  const mineBar = await row('Start the job').locator('.message-actions').boundingBox();
  assert.ok(mineBar.x + mineBar.width <= mine.x + 1, `the bar is beside my bubble ${JSON.stringify({ mineBar, mine })}`);
  // the bar stays reachable: moving from the bubble to the bar keeps it visible
  await row('Working on it').hover(); await row('Working on it').locator('[data-message-action=copy]').hover(); await page.waitForTimeout(200);
  assert.equal(await opacityOf(row('Working on it').locator('.message-actions'), '1'), '1');
  // Close to the bubble and easy to reach: the gap to the bubble is tiny, and a DIAGONAL way from the text to the far end of the bar never loses the bar.
  const near = await row('Working on it').locator('.message-actions').boundingBox();
  assert.ok(near.x - (theirs.x + theirs.width) <= 6, `the bar is right at the bubble (${near.x - (theirs.x + theirs.width)} px)`);
  await row('Start the job').hover(); await page.waitForTimeout(200);
  const nearMine = await row('Start the job').locator('.message-actions').boundingBox();
  assert.ok(mine.x - (nearMine.x + nearMine.width) <= 6, `my bar is right at my bubble (${mine.x - (nearMine.x + nearMine.width)} px)`);
  const first = await row('Working on it').locator('.message-actions .message-action').first().boundingBox();
  await page.mouse.move(theirs.x + 20, theirs.y + 8); await page.waitForTimeout(150);
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2, { steps: 4 }); await page.waitForTimeout(200);
  assert.equal(await opacityOf(row('Working on it').locator('.message-actions'), '1'), '1', 'a diagonal move to the bar keeps it');
  // The hover strip along the bubble edge: just beside the bubble, at the TOP (far from the bar), the bar is still shown.
  await page.mouse.move(2, 2); await page.waitForTimeout(250);
  assert.equal(await opacityOf(row('Working on it').locator('.message-actions'), '0'), '0', 'away: quiet again');
  await page.mouse.move(theirs.x + theirs.width + 30, theirs.y + 6, { steps: 3 }); await page.waitForTimeout(250);
  assert.equal(await opacityOf(row('Working on it').locator('.message-actions'), '1'), '1', 'the strip beside the bubble counts as the message');
  await page.mouse.move(2, 2); await page.waitForTimeout(200);

  // TAP: a click on the message itself shows the bar and keeps it (touch screens), a tap elsewhere or Escape hides it; links/buttons inside are not taps.
  const target = row('Working on it');
  await page.mouse.move(2, 2);
  const text = await target.locator('.body, .tui-text, p').first().boundingBox().catch(() => undefined);
  await target.click({ position: { x: 24, y: Math.min(30, theirs.height - 8) } }); await page.mouse.move(2, 2); await page.waitForTimeout(300);
  assert.equal(await target.getAttribute('data-selected') !== null, true, 'a tap selects the message');
  assert.equal(await opacityOf(target.locator('.message-actions'), '1'), '1', 'the bar stays although the pointer is gone');
  assert.equal(await opacityOf(row('Start the job').locator('.message-actions'), '0'), '0', 'only that message shows its bar');
  // The selection survives the list being redrawn by live updates.
  push('entry.appended', { message: { id: 'tap-live', role: 'assistant', text: 'Late arrival', timestamp: new Date().toISOString(), order: Date.now() } });
  await page.getByText('Late arrival', { exact: true }).waitFor(); await page.waitForTimeout(300);
  assert.equal(await row('Working on it').getAttribute('data-selected') !== null, true, 'the selection survives a redraw');
  await target.locator('[data-message-action=reply]').click(); await page.waitForTimeout(150);
  assert.ok(await page.locator('.ui-reply-bar').isVisible(), 'the bar of a tapped message works');
  await page.locator('.ui-reply-bar button').click().catch(() => {});
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  assert.equal(await target.getAttribute('data-selected'), null, 'Escape unselects');
  await target.click({ position: { x: 24, y: Math.min(30, theirs.height - 8) } }); await page.waitForTimeout(150);
  await page.locator('.workspace-content').click({ position: { x: 4, y: 4 } }); await page.waitForTimeout(200);
  assert.equal(await target.getAttribute('data-selected'), null, 'a tap elsewhere unselects');
  await target.click({ position: { x: 24, y: Math.min(30, theirs.height - 8) } }); await target.click({ position: { x: 24, y: Math.min(30, theirs.height - 8) } }); await page.waitForTimeout(150);
  assert.equal(await target.getAttribute('data-selected'), null, 'a second tap on the same message hides it again');
  void text;
 } else assert.equal(await page.locator('[data-message-action=react]').count(), 0, 'no emoji icon on an agent that does not take reactions');
 // Phone: no hover exists; tapping a message brings its bar up, and the bar sits inside the screen.
 {
  const phone = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const mobile = await phone.newPage(); const phoneErrors = []; mobile.on('pageerror', error => phoneErrors.push(error.message));
  await mobile.goto(origin);
  await mobile.waitForFunction(() => [...document.querySelectorAll('button[aria-label=Conversations]')].some(node => node.getBoundingClientRect().width > 0));
  await mobile.evaluate(() => [...document.querySelectorAll('button[aria-label=Conversations]')].find(node => node.getBoundingClientRect().width > 0).click());
  await mobile.locator('aside').waitFor({ state: 'visible' });
  await mobile.getByRole('button', { name: 'Action chat', exact: true }).first().tap();
  const msg = mobile.locator('.workspace-content article.message').filter({ hasText: 'Working on it' }).first(); await msg.waitFor();
  assert.equal(await opacityOf(msg.locator('.message-actions'), '0'), '0', 'phone: no permanent half-visible bar');
  await msg.tap({ position: { x: 24, y: 30 } }); await mobile.waitForTimeout(300);
  assert.equal(await opacityOf(msg.locator('.message-actions'), '1'), '1', 'phone: a tap on the message shows the bar');
  const inside = await msg.locator('.message-actions').boundingBox(); assert.ok(inside.x >= 0 && inside.x + inside.width <= 390, `phone: the bar is on screen ${JSON.stringify(inside)}`);
  for (const button of await msg.locator('.message-actions .message-action').all()) { const b = await button.boundingBox(); assert.ok(b.width >= 30 && b.height >= 30, 'phone: touch targets are at least 30 px'); }
  await msg.locator('[data-message-action=reply]').tap(); await mobile.waitForTimeout(200);
  assert.ok(await mobile.locator('.ui-reply-bar').isVisible(), 'phone: the tapped bar works');
  assert.deepEqual(phoneErrors, []); await phone.close();
 }
 assert.deepEqual(errors, []);
 console.log(`Message actions (${wanted.join(', ')}) work.`);
} catch (error) { console.error(error); process.exitCode = 1;
} finally { await browser.close(); await dashboard.stop?.(); for (const c of wss.clients) c.terminate(); wss.close(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
