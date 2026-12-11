// End to end: nothing of OpenUI is withheld from the agents. A block in a chat message uses
// $variables bound to inputs (a Select filter re-runs its Query), @Set / @Reset, a Form with
// validation, and @ToAssistant / a Form submit, which send a message into THIS chat.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const program = [
  '$range = "7"',
  'tickets = Query("list_tickets", {range: $range}, {count: 0})',
  'root = Stack([Heading("Interaktiv", 1), FormControl("Zeitraum", Select("range", [SelectItem("7", "7 Tage"), SelectItem("30", "30 Tage")], null, null, $range)), Metric("Tickets", tickets.count), Text("Filter: " + $range), Buttons([Button("Auf 30", @Set($range, "30"), "secondary"), Button("Zurueck", @Reset($range), "tertiary")]), ticketForm, Btn("Mehr", @ToAssistant("Erzaehl mehr", {id: 42}))])',
  'ticketForm = Form("ticket", Button("Senden", @ToAssistant("Neues Ticket")), [FormControl("Titel", Input("title", "Titel", "text", {required: true, minLength: 3})), FormControl("Prio", RadioGroup("prio", [RadioItem("Hoch", "", "high"), RadioItem("Niedrig", "", "low")], "low"))])'
].join('\n');
const text = 'Board:\n\n```openui\n' + program + '\n```';
const reads = [], sent = [];
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1 });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'pi-host', name: 'My PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (req.url === '/api/workspace/agents/pi-host/request') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: ['pi-host-v1', 'pi-live-v1'] });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') return out({ streams: [{ id: 'dash', title: 'Dash chat', projectId: null }] });
    if (capability === 'messages' && input.action === 'dashboard-tools') {
      if (input.op === 'list') return out({ tools: [{ name: 'list_tickets', kind: 'read' }] });
      reads.push(input.args?.range);
      return out({ result: { count: Number(input.args?.range) } });
    }
    if (capability === 'messages' && input.action === 'send') {
      assert.equal(input.streamId, 'dash', 'the message goes into the chat the dashboard is in'); assert.match(input.id, /^[0-9a-f-]{36}$/);
      sent.push(input.text); return out({ accepted: true });
    }
    if (input.action === 'read') return out({ id: 'dash', title: 'Dash chat', busy: false, messages: [{ id: 'm1', role: 'assistant', text }] });
    return out({});
  }
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const freePort = async () => { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const until = async (check, label) => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 50)); } assert.fail('timed out: ' + label); };
const port = await freePort(); const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage(); const errors = [], cspErrors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) cspErrors.push(message.text()); });
  await page.goto(origin); await page.getByRole('button', { name: /Dash chat/ }).first().click();
  await page.locator('.dashboard-stage .openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
  const stage = page.locator('.dashboard-stage');
  await stage.getByRole('heading', { name: 'Interaktiv' }).waitFor();
  const metric = stage.locator('[data-metric="Tickets"]');
  await until(async () => /7/.test(await metric.innerText()), 'first read with the declared default');
  assert.equal(reads[0], '7', 'the Query got the $variable default');
  // A Select bound to $range: changing it re-runs the Query with the new value.
  const select = stage.getByLabel('Zeitraum');
  assert.equal(await select.inputValue(), '7');
  await select.selectOption('30');
  await until(async () => /30/.test(await metric.innerText()), 'filter re-runs the Query');
  assert.ok(reads.includes('30')); await stage.getByText('Filter: 30').waitFor();
  // @Reset restores the declared default, @Set writes a value.
  await stage.getByRole('button', { name: 'Zurueck' }).click();
  await stage.getByText('Filter: 7').waitFor(); assert.equal(await select.inputValue(), '7');
  await stage.getByRole('button', { name: 'Auf 30' }).click();
  await stage.getByText('Filter: 30').waitFor(); assert.equal(await select.inputValue(), '30');
  // Form validation: an empty required field blocks the submit and shows the error at the field.
  const form = stage.locator('[data-form="ticket"]');
  await form.getByRole('button', { name: 'Senden' }).click();
  await form.getByRole('alert').waitFor();
  assert.equal(sent.length, 0, 'nothing is sent while the form is invalid');
  await form.getByLabel("Titel").fill('Drucker defekt');
  await form.getByLabel('Hoch').check();
  assert.equal(await form.getByRole('alert').count(), 0, 'typing clears the error');
  await form.getByRole('button', { name: 'Senden' }).click();
  await until(() => sent.length === 1, 'form submit sends a message');
  assert.match(sent[0], /^Neues Ticket\n\nForm "ticket": /); assert.match(sent[0], /"title":"Drucker defekt"/); assert.match(sent[0], /"prio":"high"/);
  // @ToAssistant with context: a message into this chat, the context attached as data.
  await stage.getByRole('button', { name: 'Mehr' }).click();
  await until(() => sent.length === 2, '@ToAssistant sends a message');
  assert.equal(sent[1], 'Erzaehl mehr\n\nContext: {"id":42}');
  assert.equal(await page.getByRole('dialog').count(), 0, 'no dialog, no confirmation');
  assert.deepEqual(errors, []); assert.deepEqual(cspErrors, [], 'no CSP violation');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: false });
  console.log('interactive dashboard browser test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.stop(); backend.closeAllConnections(); backend.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 50); }
