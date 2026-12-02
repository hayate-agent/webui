// A tab that stays open across a deployment says so: "A newer version of the WebUI is available" with Reload now / Later.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value)); for await (const chunk of req);
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], pageTitle: '', headerTitle: '', revision: 0 });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (req.url === '/api/workspace/agents') return out({ agents: [] });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  let revision = 'aaaaaaa'; let asked = 0;
  await page.route('**/build-info.json', route => { asked++; route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: '0.2.26+1.' + revision, revision, commits: 1 }) }); });
  await page.goto(origin); await page.getByText('WebUI 0.2.26+1.aaaaaaa').first().waitFor({ timeout: 8000 });
  const notice = page.locator('.version-notice');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(400); assert.equal(await notice.count(), 0, 'same revision: no notice');
  revision = 'bbbbbbb';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await notice.waitFor({ timeout: 5000 });
  assert.match(await notice.innerText(), /A newer version of the WebUI is available/);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(300);
  assert.equal(await notice.count(), 1, 'announced once');
  await notice.getByRole('button', { name: 'Later' }).click(); assert.equal(await notice.count(), 0, 'Later closes it');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(300);
  assert.equal(await notice.count(), 0, 'and it does not come back for the same deployment');
  // Reload now: the page loads again and then runs the new revision.
  const page2 = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  let rev2 = 'aaaaaaa'; await page2.route('**/build-info.json', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: '0.2.26+1.' + rev2, revision: rev2 }) }));
  await page2.goto(origin); await page2.getByText('WebUI 0.2.26+1.aaaaaaa').first().waitFor({ timeout: 8000 });
  rev2 = 'ccccccc'; await page2.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page2.locator('.version-notice').waitFor({ timeout: 5000 });
  await Promise.all([page2.waitForEvent('load'), page2.locator('.version-notice').getByRole('button', { name: 'Reload now' }).click()]);
  await page2.getByText('WebUI 0.2.26+1.ccccccc').first().waitFor({ timeout: 8000 });
  assert.equal(await page2.locator('.version-notice').count(), 0, 'after the reload the notice is gone (it runs the new revision)');
  assert.deepEqual(errors, []);
  console.log('Version notice: shown once when the served revision changes, Later closes it, Reload now loads the new one');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
