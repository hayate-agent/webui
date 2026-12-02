import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// The PI session picker shows when each session was last active and can sort by time, name and folder.
const day = 24 * 3600 * 1000, now = Date.now();
const sessions = [
  { id: 'old', name: 'Zebra audit', cwd: '/fixture/b', owner: 'tui', connected: true, updatedAt: now - 20 * day },
  { id: 'new', name: 'Mango release', cwd: '/fixture/c', owner: 'tui', connected: true, updatedAt: now - 60 * 1000 },
  { id: 'mid', name: 'apple cleanup', cwd: '/fixture/a', owner: 'disk', connected: false, updatedAt: now - 3 * day },
  { id: 'none', name: 'Unknown time', cwd: '/fixture/a', owner: 'tui', connected: true },
];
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
    if (capability === 'streams') return out({ streams: [], features: ['pi-chat-bindings'] });
    if (input.action === 'pi-chats' && input.operation === 'list') return out({ sessions: sessions.map(session => ({ ...session, chatStatus: 'unselected' })) });
    if (input.action === 'pi-chats' && input.operation === 'preview') return out({ messages: [{ role: 'user', text: `About ${input.sessionId}` }] });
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
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Actions for agent My PI host', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Select PI sessions…', exact: true }).click();
  const picker = page.getByRole('dialog'); await picker.getByLabel('Search PI sessions').waitFor();
  const names = () => picker.locator('[data-session-name]').allTextContents();
  assert.deepEqual(await names(), ['Mango release', 'apple cleanup', 'Zebra audit', 'Unknown time'], 'newest first by default; no time = last');
  assert.equal(await picker.locator('[data-session-time]').count(), 3, 'every session with a time shows it; none is invented for the other');
  const label = await picker.locator('section', { hasText: 'Mango release' }).locator('[data-session-time]').textContent();
  assert.match(label, /\d{1,2}:\d{2}/, `today's session shows the clock (${label})`);
  const old = await picker.locator('section', { hasText: 'Zebra audit' }).locator('[data-session-time]').getAttribute('datetime');
  assert.equal(new Date(old).getTime(), sessions[0].updatedAt - sessions[0].updatedAt % 1, 'the machine-readable time is the real one');
  const choose = async option => { await picker.getByRole('combobox', { name: 'Sort sessions' }).click(); await page.getByRole('option', { name: option, exact: true }).click(); };
  await choose('Last active (oldest first)');
  assert.deepEqual(await names(), ['Zebra audit', 'apple cleanup', 'Mango release', 'Unknown time']);
  await choose('Name (A–Z)');
  assert.deepEqual(await names(), ['apple cleanup', 'Mango release', 'Unknown time', 'Zebra audit']);
  await choose('Folder (A–Z)');
  assert.deepEqual(await names(), ['apple cleanup', 'Unknown time', 'Zebra audit', 'Mango release'], 'folders /a, /a, /b, /c');
  // Search still works after sorting, and the previews kept loading.
  await picker.getByLabel('Search PI sessions').fill('mango');
  assert.equal(await picker.locator('section:not([hidden])').count(), 1);
  await picker.getByText('user: About new').waitFor();
  assert.deepEqual(errors, []);
  console.log('Session picker: time per session, sort by time/name/folder, search and previews kept');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
