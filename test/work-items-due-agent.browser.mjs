// Shared dashboard without a work-items service: the due-task settings are read and written on the AGENT through the agent link.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const stored = { enabled: false, mode: 'invisible', time: '09:00', pollSeconds: 300, defaultGroup: 'notify', allow: [], deny: [], groups: [] };
const asked = [];
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], revision: 0 });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Minerva', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/work-items/due') { res.statusCode = 409; return out({ error: 'Install backend plugin work-items to use this feature' }); }
  if (req.url === '/api/workspace/agents/h/request' || req.url.startsWith('/api/workspace/agents/h/read')) {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = raw ? JSON.parse(raw) : { capability: new URL(req.url, 'http://x').searchParams.get('capability'), input: {} };
    if (capability === 'projects') return out({ projects: [], features: [] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [], features: ['work-items-due-v1'] });
    if (input.action === 'work-items-due') {
      asked.push(input);
      if (input.operation === 'set') Object.assign(stored, input.patch);
      return out({ settings: { ...stored } });
    }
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  const label = 'Fällige Aufgaben / Due tasks';
  const entry = page.getByLabel(label).or(page.getByTitle(label)).first();
  // The agent's features arrive with its discovery; the dialog reads them when it opens.
  await page.waitForTimeout(1500);
  await entry.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Agent: Minerva').waitFor({ timeout: 8000 });
  assert.equal(await dialog.getByText('keinen Work-Items-Dienst').count(), 0, 'no dead-end message while an agent offers the settings');
  assert.deepEqual(asked, [{ action: 'work-items-due', operation: 'get' }]);
  await dialog.getByLabel('Fällige Aufgaben abarbeiten').check();
  await dialog.getByRole('button', { name: 'Speichern' }).click();
  await dialog.waitFor({ state: 'detached', timeout: 8000 });
  assert.equal(asked.length, 2);
  assert.equal(asked[1].operation, 'set');
  assert.equal(asked[1].patch.enabled, true);
  assert.equal(stored.enabled, true, 'the agent holds the new settings');
  assert.deepEqual(errors, []); console.log('Due settings: read and saved on the agent through the agent link');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
