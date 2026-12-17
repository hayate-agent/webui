// Energy: the Agents panel keeps every card whose content did not change. One changed record redraws ONE card (its siblings keep their
// nodes, focus and hover), the aging tick with the same data writes nothing, and the day boundary redraws only the cards whose time text
// changes (a finished run of "today" turns into date + time); running work is not touched by it.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

// Modules that need the bundler (shadcn classes, the dock) are stubbed: this test is about the cards of the panel.
const stubs = { '/icon-action.js': 'export const iconAction = () => { const b = document.createElement("button"); b.type = "button"; return b; };', '/ui/button-class.js': 'export const stageButtonClass = "stage-button";' };
const server = createServer(async (req, res) => {
  try { const file = new URL(req.url, 'http://localhost').pathname; if (!/^\/(?:ui\/)?[a-z-]+\.js$/.test(file)) throw Error(); res.setHeader('content-type', 'text/javascript'); res.end(stubs[file] ?? await readFile(`dashboard/public${file}`)); }
  catch { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><body></body>'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ timezoneId: 'UTC', locale: 'en-GB', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  const evening = Date.UTC(2026, 11, 16, 23, 59, 40);
  await page.clock.install({ time: evening });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async evening => {
    const { createWorkPanel } = await import('/work-panel.js');
    window.records = [
      { id: 'main', source: 'main', state: 'active', goal: 'Answer the operator', updatedAt: evening - 5000, hiddenTasks: 0, tasks: [{ id: 't1', label: 'Think', state: 'running' }] },
      { id: 'w1', source: 'worker', state: 'active', goal: 'Build', updatedAt: evening - 4000, hiddenTasks: 0, tasks: [{ id: 'b', label: 'npm run build', state: 'running' }] },
      { id: 'w2', source: 'worker', state: 'active', goal: 'Test', updatedAt: evening - 3000, hiddenTasks: 0, tasks: [{ id: 'c', label: 'npm test', state: 'running' }] },
      { id: 'today', source: 'subagent', state: 'returned', goal: 'Read the logs', updatedAt: evening - 60000, hiddenTasks: 0, tasks: [{ id: 'x', label: 'grep', state: 'completed' }] },
      { id: 'earlier', source: 'router', state: 'returned', goal: 'Route', updatedAt: evening - 3 * 86400000, hiddenTasks: 0, tasks: [{ id: 'y', label: 'pick', state: 'completed' }] },
    ];
    window.polls = 0;
    const panel = createWorkPanel({ supported: () => true, fetchWork: async () => { window.polls++; return { records: structuredClone(window.records) }; } });
    document.body.append(panel.element); window.panel = panel;
    panel.open('chat');
    panel.showFinished();   // the "Past runs" group is open, so its cards are on screen
  }, evening);
  await page.clock.runFor(100);
  const cards = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.work-card[data-work-id]')].map(node => [node.dataset.workId, node])));
  assert.deepEqual(Object.keys(await cards()).sort(), ['earlier', 'main', 'today', 'w1', 'w2']);
  await page.evaluate(() => {
    window.kept = Object.fromEntries([...document.querySelectorAll('.work-card[data-work-id]')].map(node => [node.dataset.workId, node]));
    window.keptHeadings = [...document.querySelectorAll('.work-panel-body > .work-panel-heading, .work-panel-body > details')];
    window.seen = []; window.observer = new MutationObserver(list => { for (const record of list) window.seen.push(record); });
    window.observer.observe(document.querySelector('.work-panel-body'), { subtree: true, childList: true, attributes: true, characterData: true });
  });
  const identity = () => page.evaluate(() => Object.fromEntries(Object.entries(window.kept).map(([id, node]) => [id, node.isConnected && document.querySelector(`.work-card[data-work-id="${id}"]`) === node])));
  // Where the mutations landed: inside a kept card (by its id), or directly in the body / a group (`body`).
  const touched = () => page.evaluate(() => { const ids = new Set(); for (const record of window.seen) { const card = record.target.closest?.('.work-card[data-work-id]') ?? record.target.parentElement?.closest('.work-card[data-work-id]'); ids.add(card ? card.dataset.workId : 'body'); } window.seen = []; return [...ids].sort(); });

  // 1. Polls and aging ticks with the same work: nothing at all is written.
  const before = await page.evaluate(() => window.polls);
  await page.clock.runFor(9000);
  assert.ok(await page.evaluate(() => window.polls) - before >= 2, 'the panel kept polling');
  assert.deepEqual(await touched(), [], 'unchanged work (polls + aging ticks) writes nothing');

  // 2. One record changes: only its card is drawn anew; every sibling keeps its node and is not even touched.
  await page.evaluate(() => { window.records[2] = { ...window.records[2], goal: 'Test again', tasks: [{ id: 'c', label: 'npm test -- --watch', state: 'running' }] }; });
  await page.clock.runFor(4100);
  assert.equal(await page.locator('.work-card[data-work-id="w2"] .work-card-goal').textContent(), 'Worker · Test again', 'the changed run is shown');
  assert.deepEqual(await identity(), { main: true, w1: true, w2: false, today: true, earlier: true }, 'only the changed card is replaced');
  assert.equal(await page.evaluate(() => window.keptHeadings.every(node => node.isConnected)), true, 'headings and groups are kept');
  const order = await page.evaluate(() => [...document.querySelectorAll('.work-card[data-work-id]')].map(node => node.dataset.workId));
  assert.deepEqual(order, ['main', 'w1', 'w2', 'today', 'earlier'], 'the replaced card stays in its place');
  const changed = await touched();
  assert.ok(!changed.some(id => ['main', 'w1', 'today', 'earlier'].includes(id)), `unchanged cards see no mutation: ${changed}`);
  await page.evaluate(() => { window.kept.w2 = document.querySelector('.work-card[data-work-id="w2"]'); });

  // 3. A focused sibling keeps focus across a change of another card.
  await page.locator('.work-card[data-work-id="w1"] .work-card-head').focus();
  await page.evaluate(() => { window.records[0] = { ...window.records[0], tasks: [...window.records[0].tasks, { id: 't2', label: 'Write', state: 'pending' }] }; });
  await page.clock.runFor(4100);
  assert.equal(await page.locator('.work-card[data-work-id="main"] .work-task').count(), 2, 'the new step of the main run is shown');
  assert.equal(await page.evaluate(() => document.activeElement === window.kept.w1.querySelector('.work-card-head')), true, 'focus stays on the untouched card');
  assert.deepEqual(await identity(), { main: false, w1: true, w2: true, today: true, earlier: true });
  await touched(); await page.evaluate(() => { window.kept.main = document.querySelector('.work-card[data-work-id="main"]'); });

  // 4. Midnight: the finished run of "today" now shows date + time; that card alone is redrawn. Running work and a run of an earlier day
  //    (already date + time) keep their nodes.
  const timeBefore = await page.locator('.work-card[data-work-id="today"] .work-card-time').textContent();
  await page.clock.runFor(30000);   // past 00:00 (aging ticks + polls with the same data)
  const timeAfter = await page.locator('.work-card[data-work-id="today"] .work-card-time').textContent();
  assert.notEqual(timeAfter, timeBefore, `the time text follows the day (${timeBefore} -> ${timeAfter})`);
  assert.deepEqual(await identity(), { main: true, w1: true, w2: true, today: false, earlier: true }, 'the day boundary redraws only the card whose time text changed');
  const midnight = await touched();
  assert.ok(!midnight.some(id => ['main', 'w1', 'w2', 'earlier'].includes(id)), `unchanged cards see no mutation at midnight: ${midnight}`);

  // 5. Nothing changes after midnight either.
  await page.clock.runFor(9000);
  assert.deepEqual(await touched(), [], 'after the day boundary, unchanged work writes nothing again');
  assert.deepEqual(errors, []);
  console.log('work panel identity ok: a change redraws one card, aging writes nothing, midnight redraws only time-dependent cards');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); server.close(); }
