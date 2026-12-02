import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { applyLocal, DEFAULTS } from '../dashboard/public/preferences.js';

// Hints that do not block disappear by themselves; a status that ends on its own (connection lost) stays until its cause ends.
const state = { agent: 'a', projects: [], streams: [{ id: 's1', projectId: null, title: 'Chat eins', updatedAt: 2, messages: [], cwd: '/w' }], roots: ['/w'], settings: {} };
let prefs = { ...DEFAULTS }, refuse = false;
const backend = createServer(async (req, res) => {
  const json = (body, status = 200) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
  let data = ''; for await (const part of req) data += part;
  if (req.url === '/api/auth') return json({ required: false, authenticated: true });
  if (req.url === '/api/state') return json({ agent: 'a', chats: [], backends: { workspaces: 1 }, ui: { theme: 'system', title: 'Hayate', placeholder: 'x', workArea: 'auto', workAreaRows: 3, panels: [], actions: [] } });
  if (req.url === '/api/workspace/capabilities') return json({ workspaces: 1 });
  if (req.url === '/api/workspace/state') return json(state);
  if (req.url.startsWith('/api/workspace/events')) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (req.url === '/api/preferences') {
    if (req.method === 'GET') return json(prefs);
    if (refuse) return json({ error: 'The preferences could not be stored.' }, 503);
    const patch = JSON.parse(data); prefs = { ...applyLocal(prefs, patch), revision: prefs.revision + 1 }; return json(prefs);
  }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native { constructor(...args) { super(...args); window.workspaceEventSource = this; } };
  });
  await page.clock.install();
  await page.goto(origin); await page.waitForSelector('.workspace-stream-row');
  const box = page.locator('.workspace-error');
  // A non-blocking hint (the preference could not be saved) leaves by itself.
  refuse = true;
  await page.getByLabel('Settings for Chat eins').click();
  await page.getByRole('menuitem', { name: 'Hide chat from sidebar' }).click();
  await box.filter({ hasText: 'could not be saved' }).waitFor();
  await page.clock.fastForward(5000);
  assert.equal(await box.isVisible(), true, 'still readable after 5 s');
  await page.clock.fastForward(6000);
  assert.equal(await box.isVisible(), false, 'gone by itself after the time');
  // While the pointer is on it, it stays (the text can be read and copied).
  await page.getByLabel('Settings for Chat eins').click();
  await page.getByRole('menuitem', { name: 'Hide chat from sidebar' }).click();
  await box.filter({ hasText: 'could not be saved' }).waitFor();
  await box.hover();
  await page.clock.fastForward(60000);
  assert.equal(await box.isVisible(), true, 'held while the pointer is on it');
  await page.mouse.move(5, 5);
  await page.clock.fastForward(11000);
  assert.equal(await box.isVisible(), false, 'leaves after the pointer has gone');
  // A connection status stays until the connection is back, however long it takes.
  await page.waitForFunction(() => window.workspaceEventSource?.readyState === 1);
  await page.evaluate(() => window.workspaceEventSource.dispatchEvent(new Event('error')));
  await box.filter({ hasText: 'Workspace connection interrupted' }).waitFor();
  await page.clock.fastForward(5 * 60 * 1000);
  assert.equal(await box.isVisible(), true, 'a connection status is not removed by time');
  await page.evaluate(() => window.workspaceEventSource.dispatchEvent(new Event('open')));
  assert.equal(await box.isVisible(), false, 'it ends when the connection is back');
  assert.deepEqual(errors, []);
  console.log('Hints: non-blocking hints leave by themselves, are held under the pointer, a connection status stays');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
