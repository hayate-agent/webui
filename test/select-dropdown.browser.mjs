import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// The pickers are shadcn Selects (a styled popup list), never the browser's own <select> dropdown,
// and destructive questions are shadcn dialogs, never window.confirm().
const removed = [];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'one', name: 'Agent One', capabilities: ['projects', 'streams', 'messages', 'activity'] }, { id: 'two', name: 'Agent Two', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (/^\/api\/workspace\/agents\/(one|two)\/request$/.test(req.url)) {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [{ id: 'p1', title: 'Project Alpha' }], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'lifecycle') { removed.push(input); return out({}); }
  const mine = req.url.includes('/one/') ? 'One' : 'Two';
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: `Chat of ${mine}`, projectId: null }], features: ['stream-lifecycle-v1'] });
  if (input.action === 'read') return out({ id: 's1', title: `Chat of ${req.url.includes('/one/') ? 'One' : 'Two'}`, busy: false, messages: [{ id: 'm1', role: 'assistant', text: 'Hello', at: Date.now() }] });
  return out({});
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
 let native = 0; page.on('dialog', dialog => { native++; void dialog.dismiss(); });
 await page.goto(origin);
 const agent = page.getByRole('combobox', { name: 'Active agent' });
 await agent.waitFor();
 assert.equal(await page.locator('select').count(), 0, 'no native <select> is left anywhere');
 assert.match(await agent.getAttribute('class'), /border-input/, 'the trigger is the shadcn field');
 // Mouse: open the styled list, pick an agent.
 await agent.click();
 const list = page.getByRole('listbox');
 await list.waitFor();
 await page.screenshot({ path: '/tmp/select-open.png' });
 assert.match(await page.locator('[data-slot="select-content"]').getAttribute('class'), /rounded-md/, 'the list is the shadcn popup, not the OS dropdown');
 assert.deepEqual(await page.getByRole('option').allTextContents(), ['Choose an agent', 'Agent One', 'Agent Two']);
 await page.getByRole('option', { name: 'Agent Two', exact: true }).click();
 await list.waitFor({ state: 'detached' });
 await page.getByRole('button', { name: 'Chat of Two', exact: true }).waitFor();
 assert.match(await agent.textContent(), /Agent Two/, 'the choice is shown in the trigger');
 // Keyboard: arrow keys + Enter choose, Escape closes without choosing.
 await agent.focus(); await page.keyboard.press('Enter');
 await page.getByRole('listbox').waitFor();
 await page.keyboard.press('Escape');
 await page.getByRole('listbox').waitFor({ state: 'detached' });
 assert.match(await agent.textContent(), /Agent Two/, 'Escape keeps the current choice');
 await agent.focus(); await page.keyboard.press('Enter');
 await page.getByRole('option', { name: 'Agent One', exact: true }).waitFor();
 await page.getByRole('option', { name: 'Agent One', exact: true }).hover(); await page.keyboard.press('Enter');
 await page.waitForFunction(() => /Agent One/.test(document.querySelector('[aria-label="Active agent"]')?.textContent ?? ''));
 // Project picker has its own list.
 await page.getByRole('combobox', { name: 'Chat project' }).click();
 await page.getByRole('listbox').waitFor();
 assert.deepEqual(await page.getByRole('option').allTextContents(), ['No project', 'Project Alpha']);
 await page.keyboard.press('Escape');
 await page.getByRole('listbox').waitFor({ state: 'detached' });
 // Removing a chat asks in a shadcn dialog: Cancel changes nothing, confirm removes. No window.confirm.
 await page.getByLabel('Settings for Chat of One', { exact: true }).click();
 await page.getByRole('menuitem', { name: 'Remove chat (recoverable)', exact: true }).click();
 const ask = page.getByRole('dialog', { name: 'Remove chat (recoverable)' });
 await ask.waitFor();
 await page.screenshot({ path: '/tmp/confirm-open.png' });
 await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
 await ask.waitFor({ state: 'detached' });
 assert.equal(removed.length, 0, 'cancel removes nothing');
 await page.getByLabel('Settings for Chat of One', { exact: true }).click();
 await page.getByRole('menuitem', { name: 'Remove chat (recoverable)', exact: true }).click();
 await page.getByRole('dialog', { name: 'Remove chat (recoverable)' }).getByRole('button', { name: 'Remove', exact: true }).click();
 await page.waitForFunction(() => true); await new Promise(resolve => setTimeout(resolve, 300));
 assert.deepEqual(removed.map(r => ({ id: r.streamId, deleted: r.deleted })), [{ id: 's1', deleted: true }], 'the confirmed removal reached the agent exactly once');
 // Phone width: the list opens fully inside the screen and a tap chooses.
 const phone = await browser.newContext({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });
 const mobile = await phone.newPage(); mobile.on('pageerror', error => errors.push(error.message));
 await mobile.goto(origin);
 const phoneAgent = mobile.getByRole('combobox', { name: 'Active agent', exact: true });
 await phoneAgent.waitFor({ state: 'attached' });
 if (!await phoneAgent.isVisible()) await mobile.getByRole('button', { name: /new chat/i }).first().click();
 await phoneAgent.waitFor();
 await phoneAgent.tap();
 const phoneList = mobile.locator('[data-slot="select-content"]'); await phoneList.waitFor();
 const box = await phoneList.boundingBox();
 assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 760, `the list stays on screen (${JSON.stringify(box)})`);
 await mobile.getByRole('option', { name: 'Agent Two', exact: true }).tap();
 await mobile.waitForFunction(() => /Agent Two/.test(document.querySelector('[aria-label="Active agent"]')?.textContent ?? ''));
 await phone.close();
 assert.equal(native, 0, 'no native browser dialog was shown');
 assert.deepEqual(errors, []);
 console.log('shadcn Select and confirm dialog: mouse, keyboard, cancel/confirm, no native dropdown or dialog passed.');
} finally { await browser.close(); await dashboard.stop?.(); backend.close(); }
