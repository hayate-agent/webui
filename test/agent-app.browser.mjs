// End to end: a ```hayate-app block in a chat message runs in a SANDBOXED frame after ONE decision per agent, draws a real React +
// recharts + shadcn app, calls the agent's tools through the page, and cannot reach the page.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const app = [
 "import { useState } from 'react';",
 "import { BarChart, Bar, XAxis, YAxis } from 'recharts';",
 "import { Rocket } from 'lucide-react';",
 "import { Button, Card, CardContent } from 'hayate/ui';",
 "import { useTool, callTool } from 'hayate';",
 "type Row = { name: string; n: number };",
 "export default function App() {",
 "  const [count, setCount] = useState<number>(0);",
 "  const tickets = useTool('list_tickets', {});",
 "  const rows: Row[] = [{ name: 'a', n: 3 }, { name: 'b', n: 5 }];",
 "  let escape = 'blocked'; try { escape = String(parent.document.title); } catch { escape = 'blocked'; }",
 "  let storage = 'blocked'; try { storage = String(localStorage.length); } catch { storage = 'blocked'; }",
 "  return <Card><CardContent>",
 "    <h2 data-testid=\"title\" className=\"text-xl font-semibold\">Own app <Rocket size={16} /></h2>",
 "    <p data-testid=\"tickets\">tickets: {tickets.loading ? '…' : JSON.stringify(tickets.data)}</p>",
 "    <p data-testid=\"escape\">{escape}|{storage}</p>",
 "    <Button onClick={() => { setCount(count + 1); callTool('close_ticket', { id: count + 1 }); }}>Close {count}</Button>",
 "    <BarChart width={240} height={120} data={rows}><XAxis dataKey=\"name\" /><YAxis /><Bar dataKey=\"n\" fill=\"#ff00aa\" isAnimationActive={false} /></BarChart>",
 "  </CardContent></Card>;",
 "}",
].join('\n');
const text = 'Own app:\n\n```hayate-app\n' + app + '\n```';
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
      seen.push(input.op === 'list' ? 'list' : `${input.op}:${input.tool}:${JSON.stringify(input.args)}`);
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
let dashboard;
const browser = await chromium.launch({ headless: true });
try {
  const port = await freePort(); const origin = `http://127.0.0.1:${port}`;
  dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
  const context = await browser.newContext();
  const page = await context.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin); await page.getByRole('button', { name: /Dash chat/ }).first().click();
  const host = page.locator('.dashboard-stage [data-agent-app]');
  await host.waitFor({ timeout: 15000 });
  // 1) nothing runs before the decision: a card with three choices, the program shown as code, no frame
  assert.equal(await host.getAttribute('data-agent-app'), 'ask');
  assert.equal(await page.locator('iframe.agent-app-frame').count(), 0, 'no code runs before the operator decided');
  for (const name of ['Run once', 'Always for this agent', 'Never']) await host.getByRole('button', { name }).waitFor();
  assert.deepEqual(seen, [], 'no tool was touched before the decision');
  // 2) run once: a sandboxed frame without allow-same-origin
  await host.getByRole('button', { name: 'Run once' }).click();
  const frameElement = page.locator('iframe.agent-app-frame'); await frameElement.waitFor();
  const sandbox = await frameElement.getAttribute('sandbox');
  assert.ok(sandbox.includes('allow-scripts') && !sandbox.includes('allow-same-origin'), `sandbox attribute: ${sandbox}`);
  const frame = page.frameLocator('iframe.agent-app-frame');
  await frame.getByTestId('title').waitFor({ timeout: 20000 });
  assert.equal(await host.getAttribute('data-agent-app'), 'live');
  // 3) the app is real: TSX, recharts bars with the colour it chose, tools through the page, shadcn button styled by Tailwind
  await frame.locator('.recharts-bar-rectangle path, .recharts-bar-rectangle rect').first().waitFor();
  // the frame grows to its content: the whole chart is inside it (no clipped card, no inner scrollbar)
  await page.waitForFunction(() => { const f = document.querySelector('iframe.agent-app-frame'); return f && f.getBoundingClientRect().height >= 250; }, null, { timeout: 10000 });
  const fits = await frameElement.evaluate(e => e.getBoundingClientRect().height);
  const content = await page.frames().find(x => x.url().includes('app-sandbox')).evaluate(() => document.documentElement.scrollHeight);
  assert.ok(fits >= content - 1, `frame ${fits}px shows all content ${content}px`);
  assert.equal(await frame.locator('.recharts-bar-rectangle').count(), 2);
  assert.match(await frame.getByTestId('tickets').innerText(), /"count":7/, 'a read tool reached the agent');
  await frame.getByRole('button', { name: 'Close 0' }).click();
  await frame.getByRole('button', { name: 'Close 1' }).waitFor();
  await page.waitForFunction(() => true); for (let i = 0; i < 40 && !seen.some(entry => entry.startsWith('call:close_ticket')); i++) await page.waitForTimeout(100);
  assert.ok(seen.includes('call:close_ticket:{"id":1}'), 'a write tool ran at once, no question: ' + JSON.stringify(seen));
  const buttonBackground = await frame.getByRole('button', { name: /Close/ }).evaluate(b => getComputedStyle(b).backgroundColor);
  assert.notEqual(buttonBackground, 'rgba(0, 0, 0, 0)', 'Tailwind styled the shadcn button');
  // 4) the isolation: no access to the page or to storage from inside the frame
  assert.equal(await frame.getByTestId('escape').innerText(), 'blocked|blocked');
  assert.equal(await page.getByRole('dialog').count(), 0);
  // 5) the page's own CSP did not have to be loosened for scripts
  const csp = (await page.request.get(origin + '/')).headers()['content-security-policy'];
  assert.match(csp, /script-src 'self';/); assert.doesNotMatch(csp, /unsafe-eval|unsafe-inline/);
  // 6) "Never" is remembered per agent and shows the code instead
  await page.evaluate(() => localStorage.setItem('hayate.agent-apps.v1', JSON.stringify({ 'pi-host': 'never' })));
  await page.reload(); await page.getByRole('button', { name: /Dash chat/ }).first().click();
  await page.locator('.dashboard-stage [data-agent-app="refused"]').waitFor({ timeout: 15000 });
  assert.equal(await page.locator('iframe.agent-app-frame').count(), 0);
  // 7) "Always" starts it without any card
  await page.evaluate(() => localStorage.setItem('hayate.agent-apps.v1', JSON.stringify({ 'pi-host': 'always' })));
  await page.reload(); await page.getByRole('button', { name: /Dash chat/ }).first().click();
  await page.frameLocator('iframe.agent-app-frame').getByTestId('title').waitFor({ timeout: 20000 });
  assert.deepEqual(errors, [], 'no page errors');
  await page.frameLocator('iframe.agent-app-frame').locator('.recharts-bar-rectangle').first().waitFor(); await page.waitForTimeout(800);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  console.log('agent app browser test passed');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard?.stop(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
