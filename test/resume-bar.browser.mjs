// A saved PI session has a locked composer. The chat says why and offers ONE button that continues it; afterwards the composer is usable.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const legacy = process.argv.includes('--legacy'); let resumed = 0, failFirst = process.argv.includes('--fail'), live = false;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams' && input.action === 'resume') { assert.equal(input.acknowledged, true, 'the click carries the confirmation'); resumed++; if (failFirst) { failFirst = false; return out({ refused: 'recently-written' }); } live = true; return out({ id: 'live1', projectId: null }); }
  if (capability === 'streams') return out({ streams: [live ? { id: 'live1', title: 'Old chat', projectId: null } : { id: 'disk_1', title: 'Old chat', projectId: null, readOnly: true }], features: ['turn-control-v1', ...(legacy ? [] : ['resume-saved-v1'])] });
  if (input.action === 'read') return out({ id: input.streamId, title: 'Old chat', busy: false, readOnly: !live, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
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
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 await page.getByRole('button', { name: 'Old chat', exact: true }).first().click();
 const bar = page.locator('.resume-bar'), field = page.getByLabel('Next project step');
 await page.locator('.workspace-content').first().waitFor(); await page.waitForTimeout(500);
 assert.equal(await field.isDisabled(), true, 'a saved session has a locked composer');
 if (legacy) { assert.equal(await bar.isHidden(), true, 'an agent without resume-saved-v1 shows no button'); assert.deepEqual(errors, []); console.log('legacy ok'); }
 else {
  await bar.waitFor({ state: 'visible', timeout: 6000 });
  assert.match(await bar.textContent(), /Saved session/);
  const failing = process.argv.includes('--fail');
  await bar.getByRole('button', { name: 'Continue here' }).click();
  if (failing) {
   await bar.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 6000 });
   assert.match(await bar.textContent(), /moment ago/, 'the reason is shown'); assert.equal(await field.isDisabled(), true);
   await bar.getByRole('button', { name: 'Try again' }).click();
  }
  await page.waitForFunction(() => !document.querySelector('.resume-bar') || document.querySelector('.resume-bar').hidden, null, { timeout: 8000 });
  await page.waitForFunction(() => !document.querySelector('textarea[aria-label="Next project step"]').disabled, null, { timeout: 8000 });
  assert.equal(resumed, failing ? 2 : 1, 'asked once (twice after a failure)');
  assert.equal(await field.isEnabled(), true, 'the composer is usable after continuing');
  assert.deepEqual(errors, []); console.log('resume ok');
 }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
