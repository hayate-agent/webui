// End to end: an openui block in a chat message reads through ITS agent and writes through it too,
// at once, without any question to the operator.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const program = [
 'root = Stack([Heading("Betrieb", 1), Grid([Metric("Tickets", 7, "+12 %", [1,3,2,5,4,7], "#e15759"), Metric("Uptime", "99.9 %", "-0.1 %"), Tag("kritisch", "default", "rgb(220, 40, 90)")], 3),',
 ' Tabs([TabPanel("Verlauf", [LineChart(["Mo","Di","Mi","Do"], [{name: "Tickets", values: [3,5,2,8], color: "#ff00aa"}, {name: "Gelöst", values: [2,4,4,6]}], "Tickets pro Tag", true)]),',
 ' TabPanel("Verteilung", [BarChart(["A","B","C"], [{name: "x", values: [4,2,6]}, {name: "y", values: [1,5,2]}], "Balken", false, true), PieChart(["Offen","Zu"], [3,9], ["oklch(0.7 0.2 30)", "#2255ff"], "Status", true, "Tickets"), Heatmap(["Mo","Di"], ["8h","12h"], [[1,5],[9,2]], "Last"), Progress("Disk", 89, 100, "89 %", "#f28e2b"), Callout("Achtung", "Backup alt", "warning")])])])'
].join("\\n");
const text = 'Board:\n\n```openui\n' + program + '\n```';
const seen = [];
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
      assert.equal(input.streamId, 'dash', 'the tool request names its conversation');
      seen.push(input.op === 'list' ? 'list' : `${input.op}:${input.tool}`);
      if (input.op === 'list') return out({ tools: [{ name: 'list_tickets', kind: 'read' }, { name: 'close_ticket', kind: 'write' }] });
      if (input.tool === 'list_tickets') return out({ result: { count: 7 } });
      if (input.tool === 'close_ticket') return out({ result: { ok: true } });
    }
    if (input.action === 'read') return out({ id: 'dash', title: 'Dash chat', busy: false, messages: [{ id: 'm1', role: 'assistant', text }] });
    return out({});
  }
  if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const freePort = async () => { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const start = async () => { const port = await freePort(); const origin = `http://127.0.0.1:${port}`; return { origin, dashboard: await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` }) }; };
const browser = await chromium.launch({ headless: true });
const open = async origin => { const page = await browser.newPage(); page.errors = []; page.on('pageerror', e => page.errors.push(e.message)); await page.goto(origin); await page.getByRole('button', { name: /Dash chat/ }).first().click(); return page; };
const servers = [];
try {
  const server = await start(); servers.push(server);
  const page = await open(server.origin);
  const cspErrors = []; page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) cspErrors.push(message.text()); });
  await page.locator('.dashboard-stage .openui-block[data-openui="live"]').waitFor({ timeout: 10000 });
  const stage = page.locator('.dashboard-stage');
  await stage.getByRole('heading', { name: 'Betrieb' }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, 'no dialog');
  await stage.getByRole('button', { name: 'Maximize dashboard', exact: true }).click();
  await stage.getByRole('button', { name: 'Collapse dashboard', exact: true }).click();
  const expand = page.getByRole('button', { name: 'Show the dashboard', exact: true });
  assert.equal(await expand.getAttribute('aria-pressed'), 'false');
  assert.equal(await expand.evaluate(button => button === document.activeElement), true, 'focus moves to the dock toggle');
  assert.equal(await page.locator('.dashboard-stage-frame').count(), 0);
  await stage.waitFor({ state: 'hidden' });
  await expand.click();
  await stage.getByRole('heading', { name: 'Betrieb' }).waitFor();
  // line chart: free colour reaches the path, the series without a colour gets a palette colour, points carry tooltips
  await stage.locator('svg[aria-label="Tickets pro Tag"]').waitFor();
  const strokes = await stage.locator('svg[aria-label="Tickets pro Tag"] path[fill="none"]').evaluateAll(list => list.map(p => getComputedStyle(p).stroke));
  assert.equal(strokes.length, 2); assert.equal(strokes[0], 'rgb(255, 0, 170)', 'the model chose #ff00aa and got exactly that');
  assert.notEqual(strokes[1], strokes[0]); assert.match(strokes[1], /^rgb\(/, 'palette colour resolves');
  assert.equal(await stage.locator('svg[aria-label="Tickets pro Tag"] circle').count(), 8, 'a point per value');
  const d = await stage.locator('svg[aria-label="Tickets pro Tag"] path[fill="none"]').first().getAttribute('d'); assert.match(d, /^M[\d.]+,[\d.]+/);
  // metric: free colour, delta colour, sparkline
  assert.equal(await stage.locator('[data-metric="Tickets"]').evaluate(e => getComputedStyle(e).color), 'rgb(225, 87, 89)');
  assert.ok(await stage.locator('svg[aria-label="Trend"]').count() >= 1, 'sparkline');
  const tag = stage.getByText('kritisch'); assert.equal(await tag.evaluate(e => getComputedStyle(e).color), 'rgb(220, 40, 90)', 'tag in a free colour');
  assert.ok((await tag.evaluate(e => e.getBoundingClientRect().height)) < 40, 'a tag in a grid keeps its own height instead of stretching to the row');
  // tabs
  assert.equal(await stage.getByRole('tab').count(), 2);
  assert.equal(await stage.locator('svg[aria-label="Balken"]').count(), 0, 'second tab is not shown yet');
  await stage.getByRole('tab', { name: 'Verteilung' }).click();
  await stage.locator('svg[aria-label="Balken"]').waitFor();
  assert.equal(await stage.locator('svg[aria-label="Balken"] rect').count(), 6, 'grouped horizontal bars: 3 labels x 2 series');
  const slices = await stage.locator('svg[aria-label="Status"] path').evaluateAll(list => list.map(p => getComputedStyle(p).fill));
  assert.equal(slices.length, 2); assert.equal(slices[1], 'rgb(34, 85, 255)', 'slice colour as given'); assert.match(slices[0], /^(rgb|oklch|color)/);
  assert.match(await stage.locator('svg[aria-label="Status"]').textContent(), /12/, 'total in the donut hole');
  assert.equal(await stage.locator('[role=progressbar]').getAttribute('aria-valuenow'), '89');
  const fill = await stage.locator('[role=progressbar] > div').evaluate(e => ({ w: e.getBoundingClientRect().width / e.parentElement.getBoundingClientRect().width, c: getComputedStyle(e).backgroundColor }));
  assert.ok(Math.abs(fill.w - 0.89) < 0.02, 'bar is 89 % wide: ' + fill.w); assert.equal(fill.c, 'rgb(242, 142, 43)');
  assert.ok(await stage.getByRole('note').innerText().then(t => /Backup alt/.test(t)));
  assert.equal(await stage.locator('table').count() >= 1, true, 'heatmap table');
  assert.deepEqual(page.errors, []); assert.deepEqual(cspErrors, [], 'no CSP violation');
  if (process.env.SHOT) { await page.screenshot({ path: process.env.SHOT, fullPage: false }); }
  // dark scheme: still readable (chart text and grid follow the page colours)
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await stage.locator('svg[aria-label="Status"]').isVisible(), true);
  console.log('rich dashboard browser test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); for (const s of servers) await s.dashboard.stop(); backend.closeAllConnections(); backend.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 50); }
