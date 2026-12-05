import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDashboard } from '../server/server.mjs';

const dash = 'Here:\n\n```openui\nroot = Stack([Metric("Open", 3)])\n```';
const records = [
  { id: 'turn', source: 'turn', state: 'active', goal: 'Now', updatedAt: 9, hiddenTasks: 0, tasks: [{ id: 'a', label: 'bash: ls', state: 'running' }] },
  { id: 'old1', source: 'subagent', state: 'returned', goal: 'Older one', updatedAt: 3, hiddenTasks: 0, tasks: [] },
];
const FEATURES = ['work-list-v1', 'orders-list-v1', 'reactions-v1', 'turn-control-v1'];
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
  if (req.url === '/api/auth') return out({ required: false, authenticated: true });
  if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
  if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], pinned: [], revision: 0 });
  if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false });
  if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
  if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'Agent', capabilities: ['projects', 'streams', 'messages', 'activity'], features: FEATURES }] });
  if (req.url === '/api/workspace/agents/h/request') {
    let raw = ''; for await (const chunk of req) raw += chunk; const { capability, input } = JSON.parse(raw);
    if (capability === 'projects') return out({ projects: [], features: FEATURES });
    if (capability === 'activity') return out({ streams: [] });
    if (capability === 'streams') {
      if (input?.action === 'orders') return out({ orders: [] });
      return out({ streams: [{ id: 's1', title: 'Chat eins', projectId: null }, { id: 's2', title: 'Chat zwei', projectId: null }], features: FEATURES });
    }
    if (input.action === 'work') return out(input.streamId === 's2' ? { records: [], total: 0 } : { records, total: records.length });
    if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, features: FEATURES, messages: [{ id: 'm1', role: 'user', text: 'hi', timestamp: 1000 }, { id: 'm2', role: 'assistant', text: input.streamId === 's2' ? 'Plain answer' : dash, timestamp: 2000 }, { id: 'm3', role: 'assistant', text: 'short answer', timestamp: 3000 }, { id: 'm4', role: 'assistant', text: 'A long answer that fills most of the column. '.repeat(14), timestamp: 4000 }] });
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
// Reactions and horizontal scrolling: with the Agents / dashboard panels open, at every width, ALL emojis of the picker can be reached (not cut by the
// chat column or hidden behind the composer) and nothing in the page scrolls sideways (up and down is fine).
try {
  // Chat eins has the Agents panel and a dashboard beside the chat (narrow column); Chat zwei has neither (wide column, list folded or not).
  for (const [width, chat, fold] of [[1600, 'Chat eins'], [1280, 'Chat eins'], [1000, 'Chat eins'], [820, 'Chat eins'], [1280, 'Chat zwei'], [1000, 'Chat zwei', true], [900, 'Chat zwei', true]]) {
    const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.getByRole('button', { name: chat, exact: true }).first().click();
    if (fold) await page.getByRole('button', { name: 'Hide the conversation list' }).click().catch(() => {});
    await page.waitForSelector('.workspace-chat-column', { timeout: 8000 }); await page.waitForTimeout(900);
    const sideways = () => page.evaluate(() => {
      const wide = [];
      for (const el of document.querySelectorAll('body *')) { const style = getComputedStyle(el); if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(style.overflowX)) wide.push(`${el.tagName}.${String(el.className).slice(0, 40)}`); }
      return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, wide };
    });
    assert.deepEqual(await sideways(), { page: 0, wide: [] }, `${width} ${chat}${fold ? ' folded' : ''}: nothing scrolls sideways`);
   // The short last-but-one answer (picker at its side / below it) and the long last one (the picker would leave the column at the right).
   for (const which of [-2, -1]) {
    const row = page.locator('.workspace-content article.message.assistant').nth(which); await row.scrollIntoViewIfNeeded(); await row.hover();
    await row.locator('[data-message-action=react]').first().click(); await page.waitForTimeout(300);
    const emojis = page.locator('.reaction-picker .reaction-choice'); assert.equal(await emojis.count(), 8);
    // every emoji is the topmost element at its centre AND inside the visible chat area (above the composer)
    const reach = await page.evaluate(() => {
      const area = document.querySelector('.workspace-content').getBoundingClientRect(), composer = document.querySelector('.ui-composer-host').getBoundingClientRect();
      return [...document.querySelectorAll('.reaction-picker .reaction-choice')].map(button => {
        const box = button.getBoundingClientRect(), x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2, top = document.elementFromPoint(x, y);
        return !!top && (top === button || button.contains(top)) && box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= Math.min(area.bottom, composer.top);
      });
    });
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${width}-${chat.slice(-3)}-${which}.png` });
    assert.deepEqual(reach, Array(8).fill(true), `${width} ${chat}${fold ? ' folded' : ''}: all 8 emojis are reachable ${JSON.stringify(reach)}`);
    assert.deepEqual(await sideways(), { page: 0, wide: [] }, `${width} ${chat}${fold ? ' folded' : ''}: still no sideways scroll with the picker open`);
    // the last emoji can really be clicked
    await emojis.nth(7).click(); await page.waitForTimeout(200);
    assert.equal(await page.locator('.reaction-picker').count(), 0, `${width} ${chat}${fold ? ' folded' : ''}: choosing closes the picker`);
   }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('reaction picker: all emojis reachable and no sideways scrolling, narrow and wide chat column');
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await browser.close(); await dashboard.stop?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
