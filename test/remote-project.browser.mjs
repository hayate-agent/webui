import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// New project on another agent: only an agent announcing `project-create-v1` offers "New project…" in its menu; the project is
// created through the agent protocol with a folder the agent offers, and an answer { error } is shown instead of silently ignored.
const calls = [];
const BASE = ['idempotent-stream-create', 'standalone-chats', 'organize-streams', 'working-directory-v1', 'turn-control-v1'];
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [
  { id: 'akira', name: 'Akira Test', capabilities: ['projects', 'streams', 'messages', 'activity'], features: [...BASE, 'project-create-v1'] },
  { id: 'randy', name: 'Randy Waterhouse', capabilities: ['projects', 'streams', 'messages', 'activity'], features: BASE }] });
 const match = /^\/api\/workspace\/agents\/(akira|randy)\/request$/.exec(req.url);
 if (match) {
  const agent = match[1];
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw); calls.push({ agent, capability, ...input });
  if (capability === 'projects' && input.action === 'create') return out(input.title === 'Denied' ? { error: 'not-allowed' } : { id: 'p1', title: input.title, cwd: input.cwd });
  if (capability === 'projects') return out({ projects: calls.some(c => c.action === 'create' && c.title === 'Docs') ? [{ id: 'p1', title: 'Docs', cwd: '/work/docs' }] : [], features: [...BASE, 'project-create-v1'] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'directories') return out(input.path ? { directory: input.path, parent: null, entries: [] } : { roots: ['/work'], defaultCwd: '/work' });
  if (capability === 'streams' && input.action === 'move') return out({ id: input.streamId, projectId: input.projectId });
  if (capability === 'streams') return out({ streams: agent === 'akira' ? [{ id: 'r1', title: 'Loose chat', projectId: null }] : [], features: agent === 'akira' ? [...BASE, 'project-create-v1'] : BASE });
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
 await page.goto(origin);
 const menu = async name => { await page.locator(`[data-agent-id="${name}"] .workspace-agent-heading`).click(); await new Promise(resolve => setTimeout(resolve, 800)); await page.locator(`[data-agent-id="${name}"] .workspace-agent-header button`).last().click(); };
 await page.locator('[data-agent-id="randy"]').waitFor({ timeout: 8000 });
 await menu('randy');
 assert.equal(await page.getByRole('menuitem', { name: 'New project…', exact: true }).count(), 0, 'an agent without project-create-v1 offers no project');
 await page.keyboard.press('Escape');
 await menu('akira');
 await page.getByRole('menuitem', { name: 'New project…', exact: true }).click();
 const dialog = page.getByRole('dialog', { name: 'New project' });
 await dialog.getByLabel('Project name').fill('Denied'); await dialog.getByLabel('Folder on the agent').fill('/etc');
 await dialog.getByRole('button', { name: /^(Create|Save|OK)/ }).click();
 await page.locator('[role=alert]:visible', { hasText: 'does not allow a project' }).first().waitFor({ timeout: 5000 });
 await dialog.getByLabel('Project name').fill('Docs'); await dialog.getByLabel('Folder on the agent').fill('/work/docs');
 await dialog.getByRole('button', { name: /^(Create|Save|OK)/ }).click();
 for (let i = 0; i < 50 && !calls.some(c => c.action === 'create' && c.title === 'Docs'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 const sent = calls.find(c => c.action === 'create' && c.title === 'Docs');
 assert.equal(sent?.agent, 'akira'); assert.equal(sent.cwd, '/work/docs'); assert.match(sent.idempotencyKey, /^[0-9a-f-]{36}$/);
 // A chat without a project can be moved into a project created on the spot.
 await page.locator('[data-agent-id="akira"]').getByText('Loose chat').first().click({ button: 'right' });
 await page.getByRole('menuitem', { name: 'Move to new project…', exact: true }).click();
 const second = page.getByRole('dialog', { name: 'New project' });
 await second.getByLabel('Project name').fill('Moved'); await second.getByLabel('Folder on the agent').fill('/work/moved');
 await second.getByRole('button', { name: /^(Create|Save|OK)/ }).click();
 for (let i = 0; i < 50 && !calls.some(c => c.action === 'move'); i++) await new Promise(resolve => setTimeout(resolve, 100));
 const moved = calls.find(c => c.action === 'move');
 assert.equal(moved?.streamId, 'r1'); assert.equal(moved.projectId, 'p1');
 assert.deepEqual(errors, []);
 console.log('Remote project: only agents with project-create-v1 offer it, refusals are shown, the project is created with a folder and a key.');
} finally { await browser.close(); await dashboard.stop?.(); await new Promise(resolve => backend.close(resolve)); }
