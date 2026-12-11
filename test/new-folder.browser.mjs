import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// New folder in the folder dialog: an agent with `directory-create-v1` gets "Create folder"; one with only
// `working-directory-v1` can choose but not create (no button). Refusals are shown, the created folder is opened and used.
const calls = [];
const CREATE = ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1', 'directory-create-v1', 'turn-control-v1'];
const CHOOSE = ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1', 'turn-control-v1'];
const made = new Set();
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: CREATE },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: CHOOSE }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1], features = agent === 'akira' ? CREATE : CHOOSE;
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'projects') return out({ projects: [], features });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'directories') {
   if (!input.path) return out({ roots: ['/work'] });
   const entries = [{ name: 'sub', path: '/work/sub' }, ...[...made].filter(p => p.startsWith(input.path + '/')).map(p => ({ name: p.split('/').pop(), path: p }))];
   return out({ directory: input.path, parent: input.path === '/work' ? null : '/work', entries });
  }
  if (capability === 'streams' && input.action === 'make-directory') {
   if (input.name === 'sub') return out({ error: 'exists' });
   if (input.name === 'nope') return out({ error: 'not-allowed' });
   const directory = input.path + '/' + input.name; made.add(directory); return out({ directory, parent: input.path });
  }
  if (capability === 'streams' && input.action === 'create') return out({ id: 'r1', title: input.title, projectId: null });
  if (capability === 'streams') return out({ streams: calls.some(c => c.agent === agent && c.action === 'create') ? [{ id: 'r1', title: 'Hallo', projectId: null }] : [], features });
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
const start = async (page, name, text) => {
 await page.goto(origin);
 await page.getByRole('button', { name: '＋ New chat', exact: true }).click();
 await page.getByRole('combobox', { name: 'Active agent', exact: true }).click();
 await page.getByRole('option', { name, exact: true }).click();
 await page.getByLabel('Next project step').fill(text);
 // The folder is optional and chosen BEFORE sending with the composer's folder button; sending never asks.
 await page.getByRole('button', { name: 'Choose working directory (optional)', exact: true }).click();
};
const sendNow = page => page.getByRole('button', { name: 'Send ↑', exact: true }).click();
try {
 const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
 const dialog = page.getByRole('dialog', { name: 'Choose working directory' });
 const name = dialog.getByRole('textbox', { name: 'New folder name' });

 await start(page, 'Akira Test', 'Hallo');
 await dialog.waitFor({ timeout: 8000 });
 // In the list of roots nothing can be created yet.
 await dialog.getByRole('button', { name: 'Use this folder' }).waitFor({ state: 'visible' });
 await name.waitFor({ state: 'visible' });
 // A name that is already there / not allowed is explained, nothing is created, the dialog stays.
 await name.fill('sub'); await dialog.getByRole('button', { name: 'Create folder' }).click();
 await dialog.getByRole('alert').filter({ hasText: 'already exists' }).waitFor({ timeout: 5000 });
 await name.fill('nope'); await dialog.getByRole('button', { name: 'Create folder' }).click();
 await dialog.getByRole('alert').filter({ hasText: 'does not allow' }).waitFor({ timeout: 5000 });
 // A path is refused in the browser already, the agent is not asked.
 const before = calls.filter(c => c.action === 'make-directory').length;
 await name.fill('a/b'); await dialog.getByRole('button', { name: 'Create folder' }).click();
 await dialog.getByRole('alert').filter({ hasText: 'Use a name without slashes or a leading dot.' }).waitFor({ timeout: 5000 });
 assert.equal(calls.filter(c => c.action === 'make-directory').length, before, 'a name with a slash never reaches the agent');
 // A new folder is created inside the shown one, opened, and used for the chat.
 await name.fill('Neuer Ordner'); await dialog.getByRole('button', { name: 'Create folder' }).click();
 await dialog.getByText('/work/Neuer Ordner', { exact: true }).waitFor({ timeout: 5000 });
 const request = calls.find(c => c.action === 'make-directory' && c.name === 'Neuer Ordner');
 assert.ok(request && request.capability === 'streams' && request.path === '/work', 'neutral request: path + plain name');
 assert.equal(await dialog.getByRole('alert').isVisible(), false, 'the old error is gone');
 await dialog.getByRole('button', { name: 'Use this folder' }).click();
 await sendNow(page);
 for (let i = 0; i < 40 && !calls.some(c => c.action === 'create'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 assert.equal(calls.find(c => c.agent === 'akira' && c.action === 'create')?.cwd, '/work/Neuer Ordner', 'the chat starts in the new folder');
 assert.ok(!calls.some(c => String(c.route ?? '').startsWith('/api/pi/')), 'nothing is requested from /api/pi/*');

 // An agent that can choose folders but not create them: no field, no button.
 calls.length = 0;
 await start(page, 'Randy Waterhouse', 'Hallo Randy');
 await dialog.waitFor({ timeout: 8000 });
 await dialog.getByRole('button', { name: 'sub/', exact: true }).waitFor();
 assert.equal(await dialog.locator('.dir-picker-new, .dir-picker-name, .dir-picker-create').count(), 0, 'no create field in the page at all (not just hidden) without directory-create-v1');
 assert.equal(await dialog.getByRole('button', { name: 'Create folder' }).count(), 0);
 assert.deepEqual(errors, []);
 console.log('New folder: created in the folder dialog, refusals explained, used for the chat; agents without the feature get no field.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.close(); process.exit(process.exitCode ?? 0); }
