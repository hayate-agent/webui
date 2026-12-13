import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const promptBuilder = process.env.HAYATE_PLUGINS_SOURCE ? (await import(pathToFileURL(path.join(process.env.HAYATE_PLUGINS_SOURCE, 'agent-link/enroll-prompt.mjs')))).enrollmentPrompt : undefined;

// "Invite outbound agent": the operator gets ONE prompt with the dashboard URL and the code already inside,
// copies it with one click and pastes it into the target agent. Nothing has to be typed or assembled by hand.
const invites = [];
const registered = { id: 'existing', name: 'Existing agent', endpoint: 'https://other.example.org', remoteAgent: 'other', adapter: 'hayate', capabilities: ['messages'] };
const workCode = 'WORK-ITEMS-CODE', workPrompt = `Set up Work Items with ${workCode}`;
const legacy = process.argv.includes('--legacy') || !!process.env.LEGACY;
const mismatch = process.argv.includes('--mismatch') || !!process.env.MISMATCH;
const targetType = process.argv.includes('--pi') ? 'pi' : process.argv.includes('--hayate') ? 'hayate' : process.env.AGENT_TYPE ?? 'hermes';
const PROMPT = promptBuilder ? promptBuilder({ name: 'Minerva', endpoint: 'https://dash.example.org', code: 'SECRET-CODE-123', expiresAt: 2000000000000, agentType: legacy ? 'hayate' : targetType }) : 'Connect this agent to the central Hayate dashboard "https://dash.example.org" as "Minerva".\nInvitation code: SECRET-CODE-123';
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'agent-link-relay': 1, 'local-agent': false, 'project-creation': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [registered], adapters: ['hayate', 'hayate-wss'] });
  if (req.url === '/api/work-items/v1/status') return out({ agents: [{ id: registered.id, connected: false, push: true }] });
  if (req.url === '/api/work-items/v1/deliveries') return out({ deliveries: [] });
  if (req.url === '/api/work-items/v1/agents/existing/connect') { res.statusCode = 502; return out({ error: 'Offline' }); }
  if (req.url === '/api/work-items/v1/agents/existing/enrollment' && req.method === 'POST') return out({ code: workCode, prompt: workPrompt, expiresAt: Date.now() + 600000 });
  if (req.url === '/api/workspace/agent-relay' && req.method === 'GET') return out({ agents: [], ...(legacy ? {} : { agentTypes: ['hayate', 'pi', 'hermes'] }) });
  if (req.url === '/api/workspace/agent-relay' && req.method === 'POST') {
    let raw = ''; for await (const chunk of req) raw += chunk; invites.push(JSON.parse(raw));
    res.statusCode = 201; return out({ code: 'SECRET-CODE-123', expiresAt: Date.now() + 3600000, endpoint: 'https://dash.example.org', transport: 'hayate-wss', ...(legacy ? {} : { agentType: mismatch ? 'hayate' : invites.at(-1).agentType }), ...(process.env.NO_PROMPT ? {} : { prompt: PROMPT }) });
  }
  return out({});
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}`, workItems: false });
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
  await page.getByRole('heading', { name: 'Awaiting approval (0)' }).waitFor();
  await page.getByRole('heading', { name: 'Registered agents (1)' }).waitFor();
  const card = page.getByRole('article', { name: 'Registered agent Existing agent' });
  await card.getByRole('button', { name: 'Connect Work Items', exact: true }).click();
  await card.getByRole('status').filter({ hasText: 'setup was not confirmed' }).waitFor();
  await card.getByRole('button', { name: 'Create Work Items setup prompt' }).click();
  const workDialog = page.getByRole('dialog', { name: 'Work Items setup' });
  assert.equal(await workDialog.getByLabel('Work Items setup prompt').inputValue(), workPrompt);
  assert.equal(await workDialog.getByLabel('Work Items enrollment code').getAttribute('type'), 'password');
  await workDialog.getByRole('button', { name: 'Copy prompt' }).click();
  await workDialog.getByRole('status').filter({ hasText: 'Prompt copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), workPrompt);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Invite outbound agent' }).click();
  if (!legacy) {
    await page.getByRole('combobox', { name: 'Agent type', exact: true }).click();
    await page.getByRole('option', { name: { hayate: 'Hayate', pi: 'Pi', hermes: 'Hermes' }[targetType], exact: true }).click();
  }
  await page.getByLabel('Agent name').fill('Minerva');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const prompt = page.getByLabel('Prompt for the target agent');
  if (mismatch) {
    await page.getByRole('alert').filter({ hasText: 'matching agent setup prompt' }).waitFor();
    assert.equal(await prompt.count(), 0, 'a mismatching backend prompt is never offered for copying');
    assert.deepEqual(errors, []);
    console.log('Mismatching agent setup prompt refused.');
    await browser.close(); await dashboard.stop(); backend.closeAllConnections(); backend.close();
    process.exit(0);
  }
  await prompt.waitFor();
  assert.deepEqual(invites, [{ name: 'Minerva', ...(legacy ? {} : { agentType: targetType }) }]);
  assert.equal(await prompt.inputValue(), PROMPT, 'the prompt shown is exactly what the relay produced');
  assert.equal(await prompt.getAttribute('readonly') !== null, true);
  if (!legacy) await page.getByText(`Setup for ${{ hayate: 'Hayate', pi: 'Pi', hermes: 'Hermes' }[targetType]}.`, { exact: false }).waitFor();
  // It is the first thing in the dialog, before the code-only fallback.
  const order = await page.locator('.agent-management').first().evaluate(section => [...section.children].map(child => child.textContent.trim().slice(0, 60)));
  assert.ok(order[0].startsWith('Paste this into the target agent'), `prompt first, got ${order[0]}`);
  assert.ok(order.indexOf('Code only') > order.findIndex(text => text.startsWith('Copy prompt')), 'code-only fallback comes after the prompt');
  // One click puts the whole prompt on the clipboard and says so.
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await page.getByRole('status').filter({ hasText: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), PROMPT);
  // The code itself stays masked until the operator asks.
  assert.equal(await page.getByLabel('Outbound invitation code').getAttribute('type'), 'password');
  assert.deepEqual(errors, []);
  console.log('Enrollment prompt: shown first, copied in one click, code masked.');
} finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); }
setTimeout(() => process.exit(process.exitCode ?? 0), 50);
