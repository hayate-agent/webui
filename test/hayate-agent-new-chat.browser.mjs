import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// Agents announce NEUTRAL features; the dashboard never learns which harness is below.
//  - Akira-like agent: working-directory-v1 + turn-control-v1 (a Hayate agent, no PI marker): folder choice, steer/follow-up, stop all work
//    through the neutral requests (`streams/directories`, `messages/stop`), never through /api/pi/*.
//  - Randy-like agent: an older Hayate agent that announces neither (and the old, wrong `pi-live-v1`): no dialog, no controls, nothing hangs.
const calls = [];
const NEW = ['idempotent-stream-create', 'standalone-chats', 'timeline-outline-v1', 'fork-streams', 'working-directory-v1', 'turn-control-v1'];
const OLD = ['idempotent-stream-create', 'standalone-chats', 'timeline-outline-v1', 'fork-streams', 'pi-live-v1'];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: NEW },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: OLD }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1], features = agent === 'akira' ? NEW : OLD;
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'projects') return out({ projects: [], features });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'directories') return out(input.path ? { directory: input.path, parent: '/work', entries: [{ name: 'sub', path: input.path + '/sub' }] } : { roots: ['/work'] });
  if (capability === 'streams' && input.action === 'create') return out({ id: 'r1', title: input.title, projectId: null });
  if (capability === 'streams') return out({ streams: calls.some(c => c.agent === agent && c.action === 'create') ? [{ id: 'r1', title: 'Hallo', projectId: null }] : [], features });
  if (input.action === 'send' || input.action === 'stop') return out({ accepted: true, stopped: true });
  if (input.action === 'read') return out({ id: 'r1', title: 'Hallo', busy: true, messages: [{ id: 'm1', role: 'user', text: 'Hallo', at: 1 }] });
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
const start = async (page, name) => {
 await page.goto(origin);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
 await page.getByRole('option', { name, exact: true }).click();
};
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));

 // 1) Hayate agent WITH the neutral features: folder dialog, optional; controls visible; stop goes through the neutral request.
 await start(page, 'Akira Test');
 await page.getByLabel('Next project step').fill('Hallo');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 const dialog = page.getByRole('dialog', { name: 'Choose working directory' });
 await dialog.waitFor({ timeout: 8000 });
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await dialog.getByRole('button', { name: 'sub/', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await page.getByText('Hallo').first().waitFor({ timeout: 8000 });
 const created = calls.find(c => c.agent === 'akira' && c.action === 'create');
 assert.ok(created, 'the chat was created'); assert.equal(created.cwd, '/work/sub', 'the chosen folder is sent');
 assert.ok(calls.some(c => c.agent === 'akira' && c.capability === 'streams' && c.action === 'directories'), 'folders come from the neutral request');
 await page.getByRole('combobox', { name: 'PI delivery mode' }).waitFor({ state: 'visible', timeout: 8000 });   // steer / follow up offered once the chat is open
 await page.getByRole('button', { name: /^Stop/ }).click();
 await page.waitForFunction(() => true);
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'stop'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.ok(calls.some(c => c.agent === 'akira' && c.capability === 'messages' && c.action === 'stop' && c.streamId === 'r1'), 'stop is the neutral request');
 await page.getByLabel('Next project step').fill('Noch was');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'send' && c.text === 'Noch was'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'send' && c.text === 'Noch was')?.mode, 'steer', 'the delivery mode is sent');
 assert.ok(!calls.some(c => String(c.route ?? '').startsWith('/api/pi/')), 'nothing is requested from /api/pi/*');

 // 2) The folder is optional: "Use the default folder" sends no cwd.
 calls.length = 0;
 await start(page, 'Akira Test');
 await page.getByLabel('Next project step').fill('Hallo 2');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await dialog.getByRole('button', { name: 'Use the default folder' }).click();
 for (let i = 0; i < 40 && !calls.some(c => c.agent === 'akira' && c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'create')?.cwd, undefined, 'default folder: no cwd is sent');

 // 3) An older Hayate agent (announces `pi-live-v1` by mistake, no neutral features): nothing is asked, nothing hangs, no controls.
 calls.length = 0;
 await start(page, 'Randy Waterhouse');
 assert.ok(await page.getByRole('combobox', { name: 'PI delivery mode' }).isHidden().catch(() => true), 'no delivery mode without the feature');
 await page.getByLabel('Next project step').fill('Hallo Randy');
 await page.getByRole('button', { name: 'Send ↑', exact: true }).click();
 await page.getByText('Hallo Randy').first().waitFor({ timeout: 8000 });
 assert.equal(await dialog.count(), 0, 'an agent without the feature is not asked for a folder');
 assert.equal(calls.find(c => c.agent === 'randy' && c.action === 'create')?.cwd, undefined);
 assert.ok(calls.some(c => c.agent === 'randy' && c.action === 'send' && c.mode === undefined), 'no delivery mode is sent');
 assert.ok(!calls.some(c => String(c.route ?? '').startsWith('/api/pi/')), 'nothing is requested from /api/pi/*');
 assert.deepEqual(errors, []);
 console.log('Neutral agent protocol: folders, steer/follow-up and stop work for Hayate agents; older agents are left alone.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
