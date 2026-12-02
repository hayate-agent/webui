// A dashboard row can start its task in a NEW chat: one button per ticket. Real built page, both kinds of agent:
// the dashboard's own agent (Peter) and a relayed agent (Akira, example ...). Strict mode asks first and shows the task.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const rows = [['#59689', 'Airflow PROD scheduler dead'], ['#59501', 'ClusSvc restart'], ['#59979', 'Odoo backup']];
const dashboardText = 'Tickets:\n\n```openui\nroot = Stack([Table(["Ticket", "Titel"], [["#59689", "Airflow PROD scheduler dead"], ["#59501", "ClusSvc restart"], ["#59979", "Odoo backup"]], ["Work on ticket #59689: Airflow PROD scheduler dead", "Work on ticket #59501: ClusSvc restart", ""], "Start")])\n```\n';
const calls = { local: [], relay: [] };
const localChats = [{ id: 'c1', title: 'Ticket chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null, cwd: '/work/it' }];
const localMessages = { c1: [{ id: 'm1', role: 'assistant', text: dashboardText, at: 1000 }] };
const relayChats = [{ id: 'r1', title: 'Relay ticket chat', projectId: null }]; const relayMessages = { r1: [{ id: 'rm1', role: 'assistant', text: dashboardText, timestamp: 1000 }] };
let mode = 'strict', failFirstSend = false;
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = (value, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
  let raw = ''; for await (const chunk of req) raw += chunk; const body = raw ? JSON.parse(raw) : {};
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'akira', name: 'Akira', capabilities: ['projects', 'streams', 'messages', 'activity'], features: ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1'] }] });
  if (req.url === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: localChats, settings: {} });
  if (req.url === '/api/workspace/streams' && req.method === 'POST') { calls.local.push({ create: body }); const chat = { id: 'c2', title: body.title, projectId: body.projectId, updatedAt: 2, completed: 0, read: 0, activity: null, cwd: body.cwd }; if (!localChats.some(c => c.id === 'c2')) localChats.push(chat); localMessages.c2 = []; return out(chat); }
  let match;
  if ((match = /^\/api\/workspace\/streams\/(c\d)\/messages$/.exec(req.url)) && req.method === 'POST') { calls.local.push({ send: body, chat: match[1] }); localMessages[match[1]].push({ id: body.id, role: 'user', text: body.text, at: 3000 }); return out({ accepted: true }); }
  if ((match = /^\/api\/workspace\/streams\/(c\d)(\?|$)/.exec(req.url))) return out({ ...localChats.find(c => c.id === match[1]), messages: localMessages[match[1]], completed: 0, read: 0 });
  if (req.url.startsWith('/api/workspace/dashboard-tools')) return out({ tools: [] });
  if (req.url === '/api/workspace/agents/akira/request') {
    const { capability, input } = body;
    if (capability === 'projects') return out({ projects: [], features: ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1'] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams' && input.action === 'create') { calls.relay.push({ create: input }); const chat = { id: 'r2', title: input.title, projectId: input.projectId ?? null }; if (!relayChats.some(c => c.id === 'r2')) relayChats.push(chat); relayMessages.r2 = []; return out(chat); }
    if (capability === 'streams') return out({ streams: relayChats, features: ['idempotent-stream-create', 'standalone-chats', 'working-directory-v1'] });
    if (input.action === 'dashboard-tools') return out({ tools: [] });
    if (input.action === 'send') { calls.relay.push({ send: input }); if (failFirstSend) { failFirstSend = false; return out({ error: 'The agent is not connected right now; nothing was sent.' }, 503); } relayMessages[input.streamId].push({ id: input.id, role: 'user', text: input.text, timestamp: 3000 }); return out({ accepted: true }); }
    if (input.action === 'read') return out({ id: input.streamId, title: relayChats.find(c => c.id === input.streamId)?.title, busy: false, messages: relayMessages[input.streamId] ?? [], before: null });
    if (input.action === 'submission-status') return out({ status: 'unknown' });
    return out({});
  }
  if (req.url === '/dashboard-config.json') return out({ tools: mode });
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const start = async toolMode => createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}`, dashboardTools: toolMode });
let dashboard = await start('strict');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('button', { name: 'Ticket chat', exact: true }).first().click();
  const stage = page.locator('.dashboard-stage'); await stage.locator('.openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
  assert.equal(await stage.locator('[data-start-task]').count(), 2, 'a button for every row that has a task; none for the row without one');
  // Strict: the complete task is shown and nothing happens until it is confirmed.
  await stage.locator('[data-start-task]').first().click();
  const dialog = page.getByRole('dialog'); await dialog.waitFor();
  assert.match(await dialog.textContent(), /Work on ticket #59689: Airflow PROD scheduler dead/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForTimeout(300); assert.deepEqual(calls.local, [], 'cancelled: no chat, no message');
  await stage.locator('[data-start-task]').first().click(); await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Run once' }).click();
  // A NEW chat opens, in the same folder, and the task is its first message.
  await page.getByRole('heading', { name: /Work on ticket #59689/ }).waitFor({ timeout: 10000 });
  assert.equal(calls.local.length, 2); assert.equal(calls.local[0].create.cwd, '/work/it', 'same folder as the chat the dashboard is in');
  assert.equal(calls.local[1].send.text, 'Work on ticket #59689: Airflow PROD scheduler dead'); assert.equal(calls.local[1].chat, 'c2', 'the task goes to the NEW chat, not the old one');
  assert.equal(localMessages.c1.length, 1, 'the original chat is unchanged');
  assert.match(await page.locator('.workspace-content').innerText(), /Work on ticket #59689/);
  // The relayed agent (Akira): the same button, the same result; a lost answer is retried with the SAME identities (no second chat).
  await page.getByRole('button', { name: 'Relay ticket chat', exact: true }).first().click();
  await stage.locator('.openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
  await stage.locator('[data-start-task]').nth(1).click(); await dialog.waitFor(); failFirstSend = true;
  await dialog.getByRole('button', { name: 'Run once' }).click();
  await stage.locator('[data-start-task]').nth(1).getByText('Failed - retry').waitFor({ timeout: 10000 });
  await stage.locator('[data-start-task]').nth(1).click(); await dialog.waitFor(); await dialog.getByRole('button', { name: 'Run once' }).click();
  await page.getByRole('heading', { name: /Work on ticket #59501/ }).waitFor({ timeout: 10000 });
  const creates = calls.relay.filter(call => call.create), sends = calls.relay.filter(call => call.send);
  assert.equal(creates.length, 2, 'the retry asked again with the same identity (the agent answers it with the same chat)');
  assert.equal(creates[0].create.idempotencyKey, creates[1].create.idempotencyKey, 'a retried click reuses its creation identity');
  assert.equal(sends[0].send.id, sends[1].send.id, 'and its message identity');
  assert.equal(sends.at(-1).send.text, 'Work on ticket #59501: ClusSvc restart');
  assert.ok(sends.every(call => call.send.streamId === 'r2'), 'the task goes to the NEW chat (r2), never to the chat the dashboard is in (r1)');
  assert.equal(relayMessages.r1.length, 1, 'the original relayed chat is unchanged');
  assert.ok(creates.every(call => call.create.cwd === undefined || typeof call.create.cwd === 'string'));
  assert.equal(relayChats.filter(c => c.id === 'r2').length, 1, 'one new chat');
  assert.deepEqual(errors, []);
  // Tools off: no buttons at all.
  await dashboard.stop(); dashboard = await start('off'); mode = 'off';
  const off = await browser.newPage({ viewport: { width: 1280, height: 860 } }); await off.goto(origin);
  await off.getByRole('button', { name: 'Ticket chat', exact: true }).first().click();
  await off.locator('.dashboard-stage .openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
  assert.equal(await off.locator('[data-start-task]').count(), 0, 'with tools off a dashboard cannot start anything');
  console.log('Task chat: a row starts its task in a new chat (own agent and relayed), strict asks first, retry safe, off = no buttons');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
