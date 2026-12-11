import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Folder change of an OPEN chat (`chat-directory-change-v1`): the composer's 📁 button shows the chat's folder and moves the
// chat to another one; the agent's refusal (running/queued work) is shown and the folder stays. Agents without the feature
// show no folder button in an open chat.
const calls = [];
const CHANGE = ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1', 'chat-directory-change-v1', 'turn-control-v1'];
const OLD = ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1', 'turn-control-v1'];
let cwd = '/work/a', busy = true;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: CHANGE },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: OLD }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1], features = agent === 'akira' ? CHANGE : OLD;
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'projects') return out({ projects: [], features });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'directories') {
   if (!input.path) return out({ roots: ['/work'] });
   return out({ directory: input.path, parent: input.path === '/work' ? null : '/work', entries: input.path === '/work' ? [{ name: 'a', path: '/work/a' }, { name: 'b', path: '/work/b' }] : [] });
  }
  if (capability === 'streams' && input.action === 'change-directory') {
   if (busy) { res.statusCode = 409; return out({ error: 'Session has active or queued work; change the folder when the chat is idle' }); }
   cwd = input.cwd; return out({ cwd, directories: [cwd] });
  }
  if (capability === 'streams') return out({ streams: [{ id: 'r1', title: 'Hallo', projectId: null, cwd: agent === 'akira' ? cwd : '/work/a' }], features });
  if (input.action === 'read') return out({ id: 'r1', title: 'Hallo', busy: false, messages: [{ id: 'm1', role: 'user', text: 'Hallo', at: 1 }] });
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
 const page = await browser.newPage({ viewport: { width: 900, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin + '/#/chat/akira/r1');
 const folder = page.getByRole('button', { name: 'Change chat folder', exact: true });
  await folder.waitFor({ state: 'visible', timeout: 10000 });
 await page.waitForFunction(() => document.querySelector('.ui-folder-choice')?.textContent === '📁 /work/a', null, { timeout: 8000 });
 const dialog = page.getByRole('dialog', { name: 'Chat-Ordner wechseln' });

 // Busy chat: the agent refuses, the refusal is shown, the folder stays.
 await folder.click(); await dialog.waitFor({ timeout: 8000 });
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await dialog.getByText('/work/a', { exact: true }).waitFor({ timeout: 5000 }); // starts in the chat's folder
 await dialog.getByRole('button', { name: '↑ Parent', exact: true }).click();
 await dialog.getByRole('button', { name: 'b/', exact: true }).click();
 await dialog.getByText('/work/b', { exact: true }).waitFor({ timeout: 5000 });
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.locator('.workspace-error').filter({ hasText: 'Ordnerwechsel abgelehnt' }).waitFor({ state: 'visible', timeout: 5000 });
 assert.equal(await page.locator('.ui-folder-choice').textContent(), '📁 /work/a', 'a refused change keeps the shown folder');

 // Idle chat: the change goes through and the button shows the new folder, also after the next refresh.
 busy = false;
 await folder.click(); await dialog.waitFor({ timeout: 8000 });
 await dialog.getByText('/work/a', { exact: true }).waitFor({ timeout: 5000 }); // starts in the chat's folder
 await dialog.getByRole('button', { name: '↑ Parent', exact: true }).click();
 await dialog.getByRole('button', { name: 'b/', exact: true }).click();
 await dialog.getByText('/work/b', { exact: true }).waitFor({ timeout: 5000 });
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.waitForFunction(() => document.querySelector('.ui-folder-choice')?.textContent === '📁 /work/b', null, { timeout: 8000 });
 const change = calls.filter(c => c.action === 'change-directory');
 assert.deepEqual(change.map(c => [c.agent, c.capability, c.streamId, c.cwd]), [['akira', 'streams', 'r1', '/work/b'], ['akira', 'streams', 'r1', '/work/b']]);
 await page.waitForTimeout(6000);
 assert.equal(await page.locator('.ui-folder-choice').textContent(), '📁 /work/b', 'the refreshed list keeps the new folder');

 // An agent without the feature: no folder button in its open chat, no change request.
 await page.goto(origin + '/#/chat/randy/r1'); await page.reload();
 await page.getByText('Hallo', { exact: true }).first().waitFor({ timeout: 10000 });
 await page.waitForTimeout(500);
 assert.equal(await page.locator('.ui-folder-choice').isVisible(), false, 'no folder button without chat-directory-change-v1');
 assert.ok(!calls.some(c => c.agent === 'randy' && c.action === 'change-directory'));
 assert.deepEqual(errors, []);
 console.log('Chat folder change: open chat shows its folder, busy refusal shown, idle change applied and kept; old agents unaffected.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
