// A tab that stays open across a deployment says so: "A newer version of the WebUI is available" with Reload now / Later.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createDashboard } from '../server/server.mjs';

const installation = '3b147a34-1157-4a32-9f4b-5bfd6a060f11';
const secondInstallation = 'ca9ed6c4-e16b-4ce0-9560-752b07242a4b';
const endpoint = '/api/workspace/runtime-versions/v1';
const part = (component, digit, notes) => ({ component, revision: digit.repeat(40), notes });
const oldCore = part('core', 'a', ['Original Core']);
const oldOverlay = part('plugins-overlay', 'b', ['Original overlay']);
const initial = (id, active) => ({ schema: 1, installation: id, sequence: 0, events: [], active });
let peter = initial(installation, [oldCore, oldOverlay]);
let second = initial(secondInstallation, [oldCore]);
let ready = false, offline = false, expired = false, ack = {}, attemptedPiRead = 0, unsupportedReads = 0;
const scope = '9'.repeat(64);
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  let body = ''; for await (const chunk of req) body += chunk;
  if (req.url === endpoint && !ready) unsupportedReads++;
  if (req.url === endpoint && ready) {
    if (expired) { res.statusCode = 401; return out({ error: 'Session expired' }); }
    if (req.method === 'POST') {
      const { mode, cursors, scope: presented } = JSON.parse(body);
      if (presented !== scope) { res.statusCode = 409; return out({ error: 'Scope changed' }); }
      for (const [id, n] of Object.entries(cursors)) ack[id] = mode === 'baseline' ? ack[id] ?? n : Math.max(ack[id] ?? 0, n);
    }
    return out({ schema: 1, scope, acknowledged: ack });
  }
  if (req.url.startsWith('/api/workspace/agents/peter/read?')) {
    if (offline) { res.statusCode = 503; return out({ error: 'Offline' }); }
    return out(peter);
  }
  if (req.url.startsWith('/api/workspace/agents/second/read?')) return out(second);
  if (req.url.startsWith('/api/workspace/agents/pi/read?')) attemptedPiRead++;
  if (req.url.match(/^\/api\/workspace\/agents\/(peter|second|pi)\/request$/)) return out({ streams: [], projects: [], features: ['runtime-versions-v1'] });
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], pageTitle: '', headerTitle: '', revision: 0 });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'runtime-version-history-v1': ready ? 1 : undefined });
  if (req.url === '/api/workspace/agents') return out({ agents: ready ? [
    { id: 'peter', name: 'Peter', agentType: 'hayate', connected: true, features: ['runtime-versions-v1'] },
    { id: 'second', name: 'Second agent', agentType: 'hayate', connected: true, features: ['runtime-versions-v1'] },
    { id: 'pi', name: 'Pi host', agentType: 'pi', connected: true, features: ['runtime-versions-v1'] },
  ] : [] });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
const [running, bundle] = await Promise.all(['build-info.json', 'app.js'].map(file => readFile(new URL('../dist/public/' + file, import.meta.url), 'utf8'))).then(([info, app]) => [JSON.parse(info), app]);
const offered = { revision: 'f'.repeat(40), version: '0.2.26+fffffff', notes: ['New WebUI behaviour'] };
assert.notEqual(running.revision, offered.revision);
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  let deployment = running;
  await page.route('**/build-info.json', route => route.fulfill({ json: deployment }));
  await page.goto(origin); await page.getByText('WebUI ' + running.version, { exact: true }).first().waitFor({ timeout: 8000 });
  const notice = page.locator('.version-notice');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(400); assert.equal(await notice.count(), 0, 'same revision: no notice');
  deployment = offered;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await notice.waitFor({ timeout: 5000 });
  assert.match(await notice.innerText(), /A newer version of the WebUI is available/);
  assert.match(await notice.innerText(), /New WebUI behaviour/);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(300);
  assert.equal(await notice.count(), 1, 'announced once');
  await notice.getByRole('button', { name: 'Later' }).click(); assert.equal(await notice.count(), 0, 'Later closes it');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(300);
  assert.equal(await notice.count(), 0, 'and it does not come back for the same deployment');
  // A deployment between the app request and even the first poll cannot relabel
  // the tab. Only reloading and evaluating the new app bundle advances it.
  const page2 = await browser.newPage({ viewport: { width: 1100, height: 800 }, serviceWorkers: 'block' });
  await page2.route('**/build-info.json', route => route.fulfill({ json: offered }));
  await page2.goto(origin);
  await page2.getByText('WebUI ' + running.version, { exact: true }).first().waitFor({ timeout: 8000 });
  await page2.locator('.version-notice').waitFor({ timeout: 5000 });
  assert.ok(bundle.includes(running.revision) && bundle.includes(running.version));
  await page2.route(url => url.pathname === '/app.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle.replaceAll(running.revision, offered.revision).replaceAll(running.version, offered.version) }));
  await Promise.all([page2.waitForEvent('load'), page2.locator('.version-notice').getByRole('button', { name: 'Reload now' }).click()]);
  await page2.getByText('WebUI ' + offered.version, { exact: true }).first().waitFor({ timeout: 8000 });
  assert.equal(await page2.locator('.version-notice').count(), 0, 'after the reload the notice is gone (it runs the new revision)');
  assert.deepEqual(errors, []);
  console.log('Version notice: exact WebUI changelog, Later, manual reload');

  assert.equal(unsupportedReads, 0, 'old gateways are not probed');
  ready = true;
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const runtime = await context.newPage();
  const pageErrors = []; runtime.on('pageerror', error => pageErrors.push(error.message));
  const tick = () => runtime.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const bar = runtime.locator('.version-notice');
  await runtime.goto(origin);
  const deadline = Date.now() + 8000;
  while (ack[installation] !== 0 || ack[secondInstallation] !== 0) {
    assert.ok(Date.now() < deadline, 'Both installations received independent baselines');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(await bar.count(), 0);
  assert.equal(attemptedPiRead, 0);
  const heading = runtime.getByRole('button', { name: 'Workspace settings' });
  const historyMenu = async () => {
    await heading.click();
    await runtime.getByRole('menuitem', { name: 'Updates & Changelog' }).click();
    const dialog = runtime.getByRole('dialog', { name: 'Updates & Changelog' });
    await dialog.waitFor(); return dialog;
  };
  const chatInput = runtime.locator('.workspace-composer textarea');
  await chatInput.fill('Draft must survive an installed update');
  const initialDialog = await historyMenu();
  await initialDialog.getByText('Original overlay', { exact: true }).waitFor();
  await runtime.keyboard.press('Escape');
  await initialDialog.waitFor({ state: 'hidden' });
  const changedCore = part('core', 'c', ['Core now keeps pending work', '<img src=x onerror=alert(1)>']);
  const changedOverlay = { ...part('plugins-overlay', 'd', ['Overlay now reports active versions']), fromRevision: 'e'.repeat(40) };
  const secondCore = part('core', 'e', ['Changes only for second agent']);
  const activate = (previous, changes) => ({ ...previous, sequence: previous.sequence + 1, active: changes.map(change => change.after), events: [...previous.events, { sequence: previous.sequence + 1, at: Date.now(), changes }] });
  peter = activate(peter, [{ before: oldCore, after: changedCore }, { before: oldOverlay, after: changedOverlay }]);
  second = activate(second, [{ before: oldCore, after: secondCore }]);
  offline = true;
  await tick();
  await bar.getByText('Second agent · update installed', { exact: true }).waitFor();
  assert.equal(await bar.getByText('Peter · update installed', { exact: true }).count(), 0, 'Offline candidate is not reported');
  offline = false;
  await tick();
  await bar.getByText('Peter · update installed', { exact: true }).waitFor();
  await bar.getByText('Core now keeps pending work', { exact: true }).waitFor();
  await bar.getByText('Overlay now reports active versions', { exact: true }).waitFor();
  await bar.getByText(/Target build changes only/).waitFor();
  assert.equal(await bar.locator('img').count(), 0, 'Notes render as text');
  assert.equal(await bar.getByRole('button', { name: 'Reload now' }).count(), 0, 'Installed changes need no reload');
  assert.equal(await chatInput.inputValue(), 'Draft must survive an installed update');
  const bounds = await bar.boundingBox(); assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320);
  await bar.getByRole('button', { name: 'Full changelog' }).click();
  const full = runtime.getByRole('dialog', { name: 'Updates & Changelog' });
  await full.getByText('Second agent', { exact: true }).waitFor();
  assert.ok((await full.innerText()).includes(changedOverlay.revision), 'Detailed revision is exact');
  await runtime.keyboard.press('Escape');
  await bar.getByRole('button', { name: 'Later' }).click();
  await bar.waitFor({ state: 'detached' });
  assert.deepEqual(ack, { [installation]: 1, [secondInstallation]: 1 });
  // Two real overlay-only activations arrive between observations, with Core unchanged.
  const intermediate = part('plugins-overlay', '1', ['Intermediate overlay activation']);
  peter = { ...activate(peter, [{ before: changedOverlay, after: intermediate }]), active: [changedCore, intermediate] };
  peter = { ...activate(peter, [{ before: intermediate, after: changedOverlay, rollback: true }]), active: [changedCore, changedOverlay] };
  await tick();
  await bar.getByText('Peter · update rolled back', { exact: true }).waitFor();
  await bar.getByText('2 activations in the full changelog.', { exact: true }).waitFor();
  assert.equal(await bar.getByText('Core now keeps pending work', { exact: true }).count(), 0, 'An overlay-only update does not announce Core');
  await bar.getByRole('button', { name: 'Later' }).click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(ack[installation], 3);
  await runtime.reload();
  const retained = await historyMenu();
  await retained.getByText('Peter', { exact: true }).waitFor();
  assert.equal(await bar.count(), 0, 'Acknowledged installation stays dismissed after reload');
  assert.match(await retained.innerText(), /Overlay now reports active versions/);
  await retained.getByText('Intermediate overlay activation', { exact: true }).waitFor();
  const anotherTab = await runtime.context().newPage();
  await anotherTab.goto(origin);
  await anotherTab.getByRole('button', { name: 'Workspace settings' }).click();
  await anotherTab.getByRole('menuitem', { name: 'Updates & Changelog' }).click();
  await anotherTab.getByRole('dialog').getByText('Overlay now reports active versions', { exact: true }).first().waitFor();
  assert.equal(await anotherTab.locator('.version-notice').count(), 0, 'Another tab under the same operator retains the acknowledgement');
  const authRejected = runtime.waitForResponse(response => response.url().endsWith(endpoint) && response.status() === 401);
  expired = true;
  await tick(); await authRejected;
  await retained.getByText('Peter', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await retained.getByText('Overlay now reports active versions').count(), 0, 'Expired auth clears previously loaded runtime data');
  assert.deepEqual(pageErrors, []);
  console.log('Runtime notices: two agents, grouped Core/overlay, offline suppression, 320px, accessible history and durable acknowledgement');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
