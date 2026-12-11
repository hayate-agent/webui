// One feature/menu/render/action matrix, exercised unchanged against the own agent
// and a registered remote agent. Backend owner/scope enforcement is tested in Plugins.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const centralOnly = process.argv.includes('--central');
const features = ['standalone-chats', 'idempotent-stream-create', 'rename-streams', 'organize-streams', 'stream-lifecycle-v1', 'fork-streams', 'fork-from-message-v1', 'fork-at-message-v1', 'rewind-from-message-v1', 'reactions-v1', 'turn-control-v1', 'work-list-v1', 'order-control-v1', 'orders-list-v1', 'background-jobs-v1', 'session-model-v1', 'working-directory-v1', 'directory-create-v1', 'project-create-v1', 'project-manage-v1', 'stream-settings-v1', 'stream-convert-v1', 'workspace-settings-v1'];
const states = new Map(['local', 'remote'].map(id => [id, {
  projects: [{ id: 'p', title: 'Project', cwd: '/work', directories: ['/work'], settings: {} }],
  streams: [{ id: 'c', title: 'Chat', projectId: null, settings: {}, updatedAt: 1 }, { id: 'a', title: 'Archived chat', archived: true, projectId: null, settings: {} }],
}]));
const calls = [];
async function eventually(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
const prefs = { hidden: [], pinned: [], theme: 'green', mode: 'system' };
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = (value, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
  if (url.pathname === '/api/preferences') {
    if (req.method !== 'GET') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const patch = JSON.parse(raw);
      prefs.hidden = [...new Set([...prefs.hidden.filter(key => !patch.show?.includes(key)), ...(patch.hide ?? [])])];
    }
    return out(prefs);
  }
  if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': !centralOnly, 'local-agent-protocol-v1': centralOnly ? null : 1, 'project-creation': !centralOnly });
  if (url.pathname === '/api/workspace/agents') return out({ agents: [{ id: 'remote', name: 'Remote Hayate' }] });
  if (url.pathname === '/api/workspace/state') return out({ agent: 'Peter', ...states.get('local') });
  if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  const match = /^\/api\/workspace\/agents\/(local|remote)\/request$/.exec(url.pathname);
  if (match) {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw), agent = match[1], state = states.get(agent);
    calls.push({ agent, capability, input });
    const stream = state.streams.find(s => s.id === input.streamId);
    if (input.action === 'list') return out(capability === 'projects' ? { projects: state.projects } : { features, streams: state.streams });
    if (input.action === 'read') {
      // Make stale content from the previous agent/chat observably different.
      // Delay delivery to exercise the selection/render settlement boundary.
      await new Promise(resolve => setTimeout(resolve, 100));
      return out({ ...stream, messages: [{ id: 'm', role: 'user', text: `History on ${agent}/${input.streamId}`, at: 1000 }], usage: { model: 'p/fast' } });
    }
    if (input.action === 'lifecycle') { Object.assign(stream, Object.fromEntries(['archived', 'deleted'].filter(k => k in input).map(k => [k, input[k]]))); return out({ archived: !!stream.archived, deleted: !!stream.deleted }); }
    if (input.action === 'rename') { stream.title = input.title; return out(stream); }
    if (input.action === 'settings') { (capability === 'projects' ? state : stream).settings = input.settings; return out({ updated: true }); }
    if (input.action === 'update') { Object.assign(state.projects.find(p => p.id === input.projectId), input.patch); return out({ updated: true }); }
    if (input.action === 'models') return out({ models: [{ ref: 'p/fast', reasoning: ['low', 'high'] }], current: { model: 'p/fast', thinking: 'low' } });
    if (input.action === 'work') return out({ records: [], total: 0 });
    if (input.action === 'orders') return out({ orders: [], total: 0 });
    if (input.action === 'directories') return out({ roots: ['/work'] });
    if (input.action === 'stop') return out({ stopped: true });
    if (input.action === 'send') return out({ accepted: true });
    if (input.action === 'submission-status') return out({ status: 'unknown' });
    return out({});
  }
  return out({ error: `Unexpected route ${req.url}` }, 404);
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  const menus = [];
  if (centralOnly) assert.equal(await page.locator('.workspace-agent-group[data-agent-id="local"]').count(), 0);
  for (const agent of centralOnly ? ['remote'] : ['local', 'remote']) {
    if (agent === 'remote') states.get('remote').streams.push({ id: 'late', title: 'Archived after discovery', archived: true, projectId: null });
    const group = page.locator(`.workspace-agent-group[data-agent-id="${agent}"]`);
    await group.getByRole('button', { name: 'Settings for Chat', exact: true }).waitFor();
    // Both names use exactly the same menu builder, including locally missing export.
    await group.getByRole('button', { name: 'Settings for Chat', exact: true }).click();
    const menu = page.getByRole('menu');
    const names = await menu.getByRole('menuitem').allTextContents(); menus.push(names);
    for (const label of ['Export conversation…', 'Rename chat', 'Archive chat', 'Settings', 'Convert to project', 'Fork chat']) assert.ok(names.includes(label), `${agent}: ${label}`);
    await page.keyboard.press('Escape');
    await group.getByRole('button', { name: /for agent/ }).first().click();
    await page.getByRole('menuitem', { name: 'Archived / removed chats…', exact: true }).click();
    const archived = page.getByRole('dialog', { name: 'Archived / removed chats', exact: true });
    if (agent === 'remote') await archived.getByRole('button', { name: 'Restore Archived after discovery (archived)', exact: true }).waitFor();
    await archived.getByRole('button', { name: 'Restore Archived chat (archived)', exact: true }).click();
    await page.waitForURL(url => url.hash === `#/chat/${agent}/a`);
    await page.getByText(`History on ${agent}/a`, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, `#/chat/${agent}/a`);
    // The UI may render before its background capability calls reach the fixture backend: wait, bounded.
    await eventually(() => calls.some(c => c.agent === agent && c.input.action === 'lifecycle' && c.input.archived === false), `${agent}: lifecycle restore call`);
    await eventually(() => calls.some(c => c.agent === agent && c.input.action === 'read' && c.input.streamId === 'a'), `${agent}: history read call`);
    await group.getByRole('button', { name: 'Chat', exact: true }).first().click();
    await page.getByText(`History on ${agent}/c`, { exact: true }).waitFor();
    await page.locator('[data-model-picker]').waitFor();
    await page.getByRole('button', { name: 'Stop PI', exact: true }).click();
    await eventually(() => calls.some(c => c.agent === agent && c.input.action === 'stop'), `${agent}: stop call`);
    await page.locator('.ui-composer-host textarea').fill(`Send to ${agent}`);
    await page.locator('.ui-composer-host textarea').press('Enter');
    await page.waitForFunction(() => document.querySelector('.ui-composer-host textarea')?.value === '');
    assert.equal(calls.find(c => c.agent === agent && c.input.action === 'send')?.input.mode, 'steer', 'same delivery intent for both');
    await group.getByRole('button', { name: 'Settings for Project', exact: true }).click();
    assert.ok((await page.getByRole('menu').getByRole('menuitem').allTextContents()).includes('New subproject'));
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Workspace settings', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Global settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'global settings', exact: true });
    await settings.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Agent defaults');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    assert.ok(calls.some(c => c.agent === agent && c.capability === 'projects' && c.input.action === 'settings' && c.input.settings.instructions === 'Agent defaults'));
    // Existing local route/bookmarks still open, now through the common renderer.
    await page.reload();
    await page.getByText(`History on ${agent}/c`, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, `#/chat/${agent}/c`);
  }
  if (!centralOnly) assert.deepEqual(menus[0], menus[1], 'exact feature/menu parity for own and registered Hayate agents');
  if (!centralOnly) {
    const group = page.locator('.workspace-agent-group[data-agent-id="local"]');
    await group.getByRole('button', { name: /for agent/ }).first().click();
    await page.getByRole('menuitem', { name: 'Hide agent from sidebar', exact: true }).click();
    await page.getByRole('button', { name: 'Hidden items…', exact: true }).click();
    const visibility = page.getByRole('dialog', { name: 'Sidebar visibility', exact: true });
    assert.equal(await visibility.getByRole('button', { name: 'Show agent Peter', exact: true }).count(), 1);
    await visibility.getByRole('button', { name: 'Show agent Peter', exact: true }).click();
    await group.waitFor();
  }
  assert.deepEqual(errors, []);
  console.log('Own/remote parity: identical menus, archive restore/open, history renderer, model/stop/send, projects and bookmarks.');
} finally {
  await browser.close(); await dashboard.close?.(); backend.closeAllConnections(); backend.close();
}
process.exit(0);
