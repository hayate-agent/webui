import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

let submitted = false, checks = 0;
const backend = createServer(async (req, res) => {
  const out = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  const url = new URL(req.url, 'http://fixture');
  if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return out({ agent: 'Dashboard', backends: { workspaces: 1 }, chats: [] });
  if (url.pathname === '/api/preferences') return out({ hidden: [], pinned: [], theme: 'green', mode: 'system' });
  if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (url.pathname === '/api/workspace/agents') return out({ agents: [{ id: 'odo', name: 'Odo' }] });
  if (url.pathname === '/api/workspace/state') return out({ agent: 'Dashboard', projects: [], streams: [] });
  if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (url.pathname === '/api/workspace/agents/odo/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (input.action === 'list') return out(capability === 'projects' ? { projects: [] } : { features: ['mcp-oauth-v1'], streams: [] });
    if (input.action === 'mcp-oauth') {
      if (input.operation === 'list') return out({ servers: [{ name: 'notion' }, { name: 'external' }, { name: 'hermes' }], accountSetup: true });
      if (input.operation === 'account-setup') return out({ url: input.server === 'notion' ? 'https://example.test/hayate-oauth/account'
        : input.server === 'hermes' ? `https://example.test/hayate-oauth/account?ticket=${'b'.repeat(43)}` : 'javascript:alert(1)' });
      if (input.operation === 'start') return out({ id: 'test-login', status: 'starting' });
      if (input.operation === 'submit') { assert.match(input.redirectUrl, /^http:\/\/127\.0\.0\.1/); submitted = true; return out({ status: 'submitted' }); }
      if (input.operation === 'status') return out(!submitted ? { status: 'waiting', url: 'https://example.test/authorize' } : { status: ++checks < 2 ? 'waiting' : 'complete' });
    }
    return out({});
  }
  res.statusCode = 404; out({ error: 'unknown route' });
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`, dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  const group = page.locator('.workspace-agent-group[data-agent-id="odo"]');
  await group.getByRole('button', { name: /for agent Odo/ }).click();
  await page.getByRole('menuitem', { name: 'MCP sign-in…' }).click();
  const dialog = page.getByRole('dialog', { name: 'MCP sign-in · Odo' });
  await dialog.getByRole('button', { name: 'Set up account · external' }).click();
  await dialog.getByText('Account setup is unavailable', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: 'Set up account · notion' }).click();
  const setupLink = dialog.getByRole('link', { name: 'Open gateway account setup' });
  await setupLink.waitFor();
  assert.equal(await setupLink.getAttribute('href'), 'https://example.test/hayate-oauth/account');
  await dialog.getByRole('button', { name: 'Set up account · hermes' }).click();
  await dialog.getByText('Open the one-time setup link', { exact: false }).waitFor();
  assert.equal(await setupLink.getAttribute('href'), `https://example.test/hayate-oauth/account?ticket=${'b'.repeat(43)}`);
  assert.equal(await setupLink.getAttribute('rel'), 'noopener noreferrer');
  await dialog.getByRole('button', { name: 'Sign in · notion' }).click();
  await dialog.getByRole('link', { name: 'Open authorization page' }).waitFor();
  const layout = await dialog.locator('.mcp-oauth-content').evaluate(el => ({ display: getComputedStyle(el).display, gap: parseFloat(getComputedStyle(el).rowGap), width: el.querySelector('input').getBoundingClientRect().width }));
  assert.equal(layout.display, 'grid'); assert.ok(layout.gap >= 12); assert.ok(layout.width > 150);
  await dialog.getByLabel('Redirect URL').fill('http://127.0.0.1:1234/callback?code=example');
  await dialog.getByRole('button', { name: 'Complete sign-in' }).click();
  await dialog.getByText('Signed in successfully.').waitFor({ timeout: 5000 });
  assert.ok(submitted && checks >= 2); assert.equal(await dialog.getByText('Sign-in failed', { exact: false }).count(), 0); assert.deepEqual(errors, []);
  console.log('MCP OAuth waiting → complete and dialog spacing: PASS');
} finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections(); backend.close(); }
process.exit(0);
