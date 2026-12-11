// Memory limit of live openui blocks (used wherever blocks sit in a long page): at most MAX_LIVE_BLOCKS are live, the block
// the operator looks at is NEVER the one that is released, a released block comes back when it scrolls near, and a very tall
// window (more blocks near than allowed) does not make blocks push each other out in a mount/unmount loop.
import { chromium } from 'playwright';
import { build } from 'esbuild';
import assert from 'node:assert/strict';

const bundle = (await build({ stdin: { contents: "export * from './openui-block.js'; export { withDashboardContext } from './dashboard-context.js';", resolveDir: 'dashboard/public' }, bundle: true, write: false, format: 'iife', globalName: 'OB', platform: 'browser', external: ['/dashboard.js'] })).outputFiles[0].text;
const browser = await chromium.launch({ headless: true });
const run = async viewport => {
 const page = await browser.newPage({ viewport }); const errors = [];
 page.on('pageerror', error => errors.push(error.message));
 await page.setContent('<style>body{margin:0}#s{height:100vh;overflow:auto}.row{height:300px}</style><div id="s"></div>');
 await page.addScriptTag({ content: bundle });
 await page.evaluate(() => {
  window.__mounts = 0; window.__unmounts = 0; window.__visibleUnmounts = 0;
  const fake = { mountDashboard(host) { host.textContent = 'live'; window.__mounts++; return { unmount() { window.__unmounts++; const r = host.getBoundingClientRect(); if (r.bottom > 0 && r.top < innerHeight) window.__visibleUnmounts++; } }; } };
  const scroller = document.getElementById('s');
  for (let n = 0; n < 40; n++) {
   const row = document.createElement('div'); row.className = 'row'; scroller.append(row);
   const pre = document.createElement('pre'); row.append(pre);
   OB.mountOpenUIBlock(pre, 'root = Stack([])', { load: async () => fake, loadMode: async () => 'all', connect: async () => ({ tools: [], call: async () => {} }), showCode: (host, source) => { host.textContent = 'CODE ' + source; } });
  }
 });
 return page;
};
const shown = page => page.evaluate(() => [...document.querySelectorAll('.openui-block')].map(e => { const r = e.getBoundingClientRect(); return { visible: r.bottom > 0 && r.top < innerHeight, code: e.textContent.startsWith('CODE') }; }));
try {
 const discovery = await browser.newPage();
 await discovery.setContent('<section id="failed"><pre></pre></section><section id="empty"><pre></pre></section>');
 await discovery.addScriptTag({ content: bundle });
 await discovery.evaluate(() => {
  window.discoveryRequests = [];
  for (const streamId of ['failed', 'empty']) {
   const request = async (capability, input) => {
    window.discoveryRequests.push([capability, input.op, input.streamId]);
    if (streamId === 'failed') throw new Error('internal connector detail');
    return { tools: [] };
   };
   OB.withDashboardContext({ agentId: 'a', streamId, request }, () => {
    OB.mountOpenUIBlock(document.querySelector('#' + streamId + ' pre'), 'root = Stack([])', {
     load: async () => ({ mountDashboard(host, { tools }) {
      host.textContent = 'Dashboard rendered with ' + tools.length + ' tools';
      return { unmount() {} };
     } }),
    });
   });
  }
 });
 for (const id of ['failed', 'empty']) await discovery.locator('#' + id).getByText('Dashboard rendered with 0 tools').waitFor();
 assert.equal(await discovery.locator('#failed').getByRole('status').textContent(), 'Could not load dashboard tools. Tool-based actions are unavailable.');
 assert.equal(await discovery.locator('#empty').getByRole('status').count(), 0);
 assert.deepEqual(await discovery.evaluate(() => window.discoveryRequests), [['messages', 'list', 'failed'], ['messages', 'list', 'empty']]);
 await discovery.close();
 const page = await run({ width: 800, height: 700 });
 await page.waitForFunction(() => window.__mounts >= 12); await page.waitForTimeout(500);
 assert.equal(await page.evaluate(() => window.__mounts), 12, 'only as many blocks are mounted as the limit allows (no mount just to release again)');
 assert.ok(await page.evaluate(() => document.querySelectorAll('.openui-block[data-openui="live"]').length) <= 12, 'bounded');
 // Scroll far down: what is on the screen must be live once things settle, whatever was mounted first.
 // 3000 then back to 0: the blocks that were mounted FIRST are on the screen again while the first one needs room - none of THEM may go.
 for (const top of [3000, 0, 6000, 6600, 4500, 5200, 9000, 11700, 8000, 7500, 0, 5000, 600, 1500]) {
  await page.evaluate(top => { document.getElementById('s').scrollTop = top; }, top); await page.waitForTimeout(900);
  const rows = await shown(page);
  assert.deepEqual(rows.filter(row => row.visible && row.code), [], `blocks on screen at ${top} are rendered, not code`);
  assert.ok(await page.evaluate(() => document.querySelectorAll('.openui-block[data-openui="live"]').length) <= 12, 'still bounded at ' + top);
 }
 assert.equal(await page.evaluate(() => window.__visibleUnmounts), 0, 'a block that is on the screen is never the one released');
 // A tall window: more blocks near than the limit -> no endless mount/unmount.
 const tall = await run({ width: 800, height: 6000 });
 await tall.waitForFunction(() => window.__mounts >= 12); await tall.waitForTimeout(1500);
 const first = await tall.evaluate(() => window.__mounts); await tall.waitForTimeout(2500);
 assert.equal(await tall.evaluate(() => window.__mounts), first, 'no mount/unmount loop');
 assert.deepEqual([], (await tall.evaluate(() => window.__errors ?? [])));
 console.log('openui block memory test passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); process.exit(process.exitCode ?? 0); }
