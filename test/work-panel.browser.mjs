// The agent's work (steps, router and subagent runs) stands to the RIGHT of the open chat. It appears only for agents that announce
// `work-list-v1`, shows active runs first, follows the chat that is open (never a stale answer), and is below the chat on narrow screens.
import { chromium, firefox } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

const mode = process.argv.includes('--legacy') ? 'legacy' : process.argv.includes('--nostep') ? 'nostep' : 'work';
const records = { s1: [
  { id: 'r1', source: 'main', state: 'active', goal: 'Fix the keyboard overlap', updatedAt: 3, hiddenTasks: 0, tasks: [{ id: 'a', label: 'Reproduce on 673px', state: 'completed' }, { id: 'b', label: 'Write the fix', state: 'running', model: 'homelab/gpt-6.1-sol', reasoning: 'high' }, { id: 'c', label: 'Ship', state: 'pending' }] },
  { id: 'long', source: 'worker', model: 'dispatcher/worker-model', reasoning: 'off', state: 'active', goal: 'Investigate why every saved session of the whole workstation shows a locked composer after it was reopened from the dashboard and what the adapter must check before it may start a second process for it', updatedAt: 2.5, hiddenTasks: 0, tasks: [{ id: 'l', label: 'Read the adapter, the relay, the browser client and every test that touches the resume path before changing anything at all', state: 'failed' }] },
  { id: 'many', source: 'main', state: 'active', goal: 'Nine steps', updatedAt: 2.2, hiddenTasks: 2, model: 'homelab/claude-sonnet-5-5', reasoning: 'high', tasks: Array.from({ length: 9 }, (_, i) => ({ id: 'm' + i, label: 'Step number ' + (i + 1), state: i < 7 ? 'completed' : i === 7 ? 'running' : 'pending' })) },
  { id: 'r2', source: 'subagent', state: 'returned', updatedAt: 2, hiddenTasks: 0, tasks: [{ id: 'x', label: 'Read the logs', state: 'completed' }] },
  ...Array.from({ length: 5 }, (_, i) => ({ id: 'old' + i, source: 'router', state: 'returned', updatedAt: 1, hiddenTasks: 0, tasks: [{ id: 'o', label: 'Old run ' + i, state: 'completed' }] })),
], s2: [], s3: [
  { id: 'main3', source: 'turn', state: 'active', goal: 'Refactor the importer', updatedAt: 5, hiddenTasks: 0, tasks: [] },
  { id: 'run-step2', source: 'worker', dispatchId: 'd0d0d0d0-1111-2222-3333-444444444444', step: 1, role: 'high', model: 'anthropic/claude-opus-5-5', state: 'active', goal: 'Rewrite the parser', updatedAt: 5, hiddenTasks: 0,
    tasks: [{ id:'r', label:'read', state:'completed' }, { id:'b', label:'bash', state:'running' }],
    ...(process.argv.includes('--plan') ? { stepTitle: 'Rewrite the parser', stepIndex: 1, dispatchPlan: { title: 'Modernise the importer', mode: 'sequential', steps: [
      { id: 0, index: 0, role: 'simple', title: 'List the importer files', state: 'done' }, { id: 1, index: 1, role: 'high', title: 'Rewrite the parser', state: 'running' },
      { id: 2, index: 2, role: 'medium', title: 'Run the importer tests and fix failures', state: 'pending' }] } } : {}) },
  ...(process.argv.includes('--plan') ? [{ id: 'run-done-only', source: 'worker', dispatchId: 'e0e0e0e0-1111-2222-3333-444444444444', step: 0, role: 'simple', model: 'a/m', state: 'returned', updatedAt: 1, hiddenTasks: 0, tasks: [],
    dispatchPlan: { title: 'Finished dispatch', mode: 'sequential', completedEarlier: 2, steps: [{ id: 0, index: 2, role: 'simple', title: 'last', state: 'done' }, { id: 1, index: 3, role: 'high', title: 'never started', state: 'pending' }] } }] : []),
  { id: 'run-step1', source: 'worker', dispatchId: 'd0d0d0d0-1111-2222-3333-444444444444', step: 0, role: 'simple', model: 'anthropic/claude-haiku-5-5', state: 'returned', goal: 'List the importer files', updatedAt: 4, hiddenTasks: 0, tasks: [] },
  { id: 'run-step1-old', source: 'worker', dispatchId: 'd0d0d0d0-1111-2222-3333-444444444444', step: 0, role: 'simple', model: 'anthropic/claude-haiku-5-5', state: 'failed', goal: 'List the importer files', updatedAt: 3.5, hiddenTasks: 0, tasks: [] },
  { id: 'run-router', source: 'router', dispatchId: 'd0d0d0d0-1111-2222-3333-444444444444', state: 'returned', updatedAt: 3, hiddenTasks: 0, tasks: [] },
] };
const stepAsks = [];
const cron = { name: 'Report', enabled: true, running: false, schedule: '0 * * * *', occurrences: [{ id: 'previous', state: 'completed', at: 1000 }] };
const sentCommands = [];
let workCalls = 0, delaySlow = false, held = 0;
const backend = createServer(async (req, res) => {
 res.setHeader('content-type', 'application/json'); const out = value => res.end(JSON.stringify(value));
 if (req.url === '/api/auth') return out({ required: false, authenticated: true });
 if (req.url === '/api/state') return out({ agent: 'Central', backends: { workspaces: 1 }, chats: [] });
 if (req.url === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (req.url === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'project-creation': false });
 if (req.url === '/api/workspace/state') return out({ agent: 'Central', projects: [], streams: [], settings: {} });
 if (req.url === '/api/workspace/agents') return out({ agents: [{ id: 'h', name: 'PI host', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
 if (req.url === '/api/workspace/agents/h/request') {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const { capability, input } = JSON.parse(raw);
  if (capability === 'projects') return out({ projects: [], features: [] });
  if (capability === 'activity') return out({ streams: [] });
  if (capability === 'streams') return out({ streams: [{ id: 's1', title: 'Busy chat', projectId: null }, { id: 's2', title: 'Quiet chat', projectId: null }, { id: 's3', title: 'Dispatch chat', projectId: null }], features: mode === 'legacy' ? [] : mode === 'nostep' ? ['work-list-v1'] : ['work-list-v1', 'work-step-v1', 'background-jobs-v1', 'cron-list-v1'] });
  if (input.action === 'work') { workCalls++; if (mode === 'legacy') { res.statusCode = 403; return out({ error: 'not supported' }); } if (input.streamId === 's1' && delaySlow) { held++; await new Promise(r => setTimeout(r, 1500)); } return out({ records: records[input.streamId] ?? [], total: (records[input.streamId] ?? []).length }); }
  if (input.action === 'schedule') return out({ jobs: input.streamId === 's1' ? [cron] : [] });
  if (input.action === 'send') {
    sentCommands.push([input.streamId, input.text]);
    if (input.text === '/cron pause Report') setTimeout(() => { cron.enabled = false; }, 250);
    if (input.text === '/jobs pause active-job') setTimeout(() => { records.s1.find(record => record.id === 'active-job').jobState = 'paused'; }, 250);
    return out({ accepted: true });
  }
  if (input.action === 'work-step') { stepAsks.push(input); if (input.callId === 'gone') { res.statusCode = 404; return out({ error: 'Step not found' }); } return out({ id: input.callId, label: 'x', state: 'completed', input: 'npm test -- --reporter=dot', output: '<b>12 passed</b>\nline two', truncated: input.callId === 'cut' }); }
  if (input.action === 'read') return out({ id: input.streamId, title: 'chat', busy: false, messages: [{ id: 'm1', role: 'user', text: 'hello', timestamp: 1000 }], before: null, historyTruncated: false });
  return out({});
 }
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await (process.argv.includes('--firefox') ? firefox : chromium).launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
 const panel = page.locator('.work-panel');
 const assertTurning = async icon => {
  await icon.evaluate(node => node.parentElement.scrollIntoView({ block: 'nearest' }));
  // Active details can be redrawn by a poll. Resolve the locator again rather than holding a detached SVG.
  let first;
  for (let attempt = 0; attempt < 30; attempt++) {
   const transform = await icon.evaluate(node => {
    const style = getComputedStyle(node);
    return style.animationName === 'work-spin' ? style.transform : null;
   });
   if (transform && first && transform !== first) return;
   first = transform;
   await page.waitForTimeout(100);
  }
  assert.fail('expected a visible rotating work indicator: ' + icon);
 };
 const inline = panel.locator('.work-panel-inline').first();
 const closeInline = async () => { await inline.getByRole('button', { name: 'Back', exact: true }).click(); await inline.waitFor({ state: 'hidden' }); };
 if (mode === 'nostep') {
  // An agent that lists work but does not announce `work-step-v1` is never asked for a step, and offers no "Show output".
  records.s1.unshift({ id: 'tools', source: 'turn', state: 'active', goal: 'The turn', updatedAt: 9, hiddenTasks: 0, tasks: [{ id: 'call1', label: 'bash: npm test', state: 'completed' }] });
  await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click();
  await page.locator('.work-card[data-work-id="tools"]').waitFor({ timeout: 9000 });
  await page.locator('.work-card[data-work-id="tools"]').click();
  const detail = inline; await detail.waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await detail.locator('.work-detail-step').count(), 1, 'the step is listed');
  assert.equal(await detail.locator('.work-detail-step-open').count(), 0, 'but cannot be opened');
  assert.equal(stepAsks.length, 0, 'and nothing was asked');
  const head = detail.locator('.work-detail-head > .work-icon');
  await assertTurning(head);
  const hide = hidden => page.evaluate(value => {
   if (value) Object.defineProperty(document, 'hidden', { value, configurable: true });
   else delete document.hidden;
   document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await hide(true);
  assert.equal(await panel.evaluate(root => root.getAnimations({ subtree: true }).filter(a => a.animationName === 'work-spin').length), 0, 'background tab');
  await hide(false);
  await assertTurning(head);
  assert.equal(await detail.locator('.work-detail-step .work-icon').evaluate(node => getComputedStyle(node).animationName), 'none');
  console.log('work panel: step output only for agents that announce it'); process.exit(0);
 }
 if (mode === 'legacy') {
  await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click();
  await page.locator('.workspace-content').first().waitFor();
  await page.waitForTimeout(600);
  assert.equal(workCalls, 0, 'an agent without work-list-v1 is never asked');
  assert.equal(await panel.isHidden(), true, 'and no panel is shown');
  assert.deepEqual(errors, []); console.log('legacy ok'); process.exitCode = 0;
 } else {
  // A supported idle chat still shows Main.
  await page.getByRole('button', { name: 'Quiet chat', exact: true }).first().click();
  await page.locator('.workspace-content').first().waitFor(); await page.waitForTimeout(400);
  await panel.getByText('No active chat turn').waitFor({ timeout: 8000 });
  // A chat with work: the panel appears to the RIGHT of the chat, active run first.
  await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click();
  await panel.waitFor({ state: 'visible', timeout: 8000 });
  const accordion = label => panel.locator('details.work-panel-accordion').filter({ has: page.locator('summary').filter({ hasText: label }) });
  await accordion('Past runs').getByText('Past runs (6)', { exact: true }).waitFor({ timeout: 8000 });
  assert.deepEqual(await panel.locator('.work-panel-body .work-panel-heading').allTextContents(), ['Main thread', 'Dispatcher & worker runs', 'Past runs (6)']);   // no open jobs -> no Open jobs section
  assert.equal(await accordion('Open jobs').count(), 0, 'an empty Open jobs section is not rendered');
  assert.equal(await accordion('Past runs').evaluate(node => node.open), false);
  await accordion('Past runs').locator('summary').click();
  records.s1.unshift({ id: 'unresolved-order', source: 'order', state: 'active', goal: 'Unresolved order', updatedAt: 12, hiddenTasks: 0, tasks: [], unresolvedActions: [{ turnId: 'turn-one', id: 'action-one', name: 'write-file', state: 'unknown' }] });
  // Keep the legacy payload in the fixture during the rest of the test; it must never become a card.
  const geometry = () => page.evaluate(() => { const r = selector => { const box = document.querySelector(selector).getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height }; }; return { panel: r('.work-panel'), chat: r('.workspace-chat-column') }; });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  let box = await geometry();
  assert.ok(box.chat.right <= box.panel.left + 1, `the panel is right of the chat ${JSON.stringify(box)}`);
  assert.ok(box.chat.height > 300 && box.panel.height > 150, `usable heights ${JSON.stringify(box)}`);
  assert.equal(await page.locator('.work-card').first().getAttribute('data-state'), 'active', 'the running run is first');
  // The main thread stands out and comes first; the subagent ('long', listed by the agent BEFORE 'many') follows it.
  assert.deepEqual(await page.locator('.work-card[data-state="active"]').evaluateAll(cards => cards.map(card => card.dataset.workId)), ['r1', 'many', 'long'], 'main runs first, the subagent after them');
  assert.deepEqual(await page.locator('.work-card-role').evaluateAll(tags => tags.map(tag => tag.closest('.work-card').dataset.workId)), ['r1', 'many'], 'only Main carries the star, never Dispatcher or Worker');
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-card-role').getAttribute('aria-label'), 'Main thread', 'the star is named for screen readers');
  const worker = page.locator('.work-card[data-work-id="long"]');
  assert.equal(await worker.locator('.work-card-role').count(), 0, 'a Dispatcher worker is not Main');
  assert.equal(await worker.locator('.work-card-model').textContent(), 'worker-model · off');
  assert.equal(await worker.locator('.work-card-model').getAttribute('title'), 'Worker · dispatcher/worker-model · off');
  assert.match(await worker.locator('.work-card-goal').textContent(), /^Worker · /);
  const edge = await page.evaluate(() => ['r1', 'long'].map(id => { const style = getComputedStyle(document.querySelector(`.work-card[data-work-id="${id}"]`)); return [parseFloat(style.borderLeftWidth), style.backgroundColor]; }));
  assert.equal(edge[0][0], 3, 'the main card has an accent bar'); assert.equal(edge[1][0], 1, 'a subagent card keeps the plain border'); assert.notEqual(edge[0][1], edge[1][1], 'and a different background');
  assert.equal(await page.locator('.work-card').first().locator('.work-card-goal').textContent(), 'Fix the keyboard overlap');
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-task[data-state="running"] .work-task-label').textContent(), 'Write the fix');
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-task[data-state="running"]').getAttribute('title'), 'Write the fix · running · gpt-6.1-sol · high', 'the model is in the tooltip, not a line of its own');
  // Energy: polls (~4 s) and the aging tick (3 s) that bring the same work must not touch the panel or the dock. The spinner keeps turning
  // (CSS), the list keeps its nodes, a changed answer still appears at once.
  await page.waitForTimeout(4500);   // the answer that already carries the order above has arrived
  const quiet = await page.evaluate(() => new Promise(resolve => {
   const seen = []; const observer = new MutationObserver(list => { for (const record of list) seen.push(`${record.type}:${record.target.className || record.target.nodeName}:${record.attributeName ?? ''}`); });
   observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });   // panel, dock, header: the whole page
   setTimeout(() => { observer.disconnect(); resolve(seen); }, 9000);
  }));
  assert.deepEqual(quiet, [], `unchanged work (two polls, three aging ticks) writes nothing into the DOM: ${quiet.slice(0, 8).join(' | ')}`);
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-task[data-state="running"] svg.work-icon').getAttribute('data-icon'), 'spinner', 'the running step keeps its spinner');
  const main = panel.locator('.work-card[data-work-id="r1"]');
  await assertTurning(main.locator('.work-card-head > .work-icon'));
  await assertTurning(main.locator('.work-task[data-state="running"] > .work-icon'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await panel.evaluate(root => root.getAnimations({ subtree: true }).filter(a => a.animationName === 'work-spin').length), 0);
  const running = await page.locator('.work-card[data-work-id="r1"]').evaluate(card => { const head = card.querySelector(':scope > .work-card-head > .work-icon'), step = card.querySelector('.work-task[data-state="running"] > .work-icon'), done = card.querySelector('.work-task[data-state="completed"] > .work-icon'), style = node => getComputedStyle(node);
   return { state: card.dataset.state, word: card.querySelector('.work-card-state')?.textContent, head: head.dataset.icon, step: step.dataset.icon, headColor: style(head).color, stepColor: style(step).color, doneColor: style(done).color, muted: getComputedStyle(card.querySelector('.work-task[data-state="pending"] > .work-icon')).color, headStroke: style(head).strokeWidth, doneStroke: style(done).strokeWidth }; });
  assert.equal(running.state, 'active'); assert.match(running.word ?? '', /running/, `the head names the state ${JSON.stringify(running)}`);
  assert.deepEqual([running.head, running.step], ['spinner', 'spinner'], 'running head and step keep their own (open ring) symbol');
  assert.ok(running.headColor === running.stepColor && running.headColor !== running.doneColor && running.headColor !== running.muted, `running is coloured apart from done and waiting ${JSON.stringify(running)}`);
  assert.ok(parseFloat(running.headStroke) > parseFloat(running.doneStroke), 'a static running symbol is drawn bolder');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await assertTurning(main.locator('.work-card-head > .work-icon'));
  await page.locator('.work-card[data-work-id="r1"]').evaluate(node => { window.keptCard = node; });
  records.s1[records.s1.findIndex(record => record.id === 'r1')] = { ...records.s1.find(record => record.id === 'r1'), goal: 'Fix the keyboard overlap (again)', updatedAt: 3.2 };
  await page.locator('.work-card[data-work-id="r1"] .work-card-goal').filter({ hasText: 'Fix the keyboard overlap (again)' }).waitFor({ timeout: 9000 });
  assert.equal(await page.evaluate(() => window.keptCard.isConnected), false, 'changed work is drawn anew');
  records.s1[records.s1.findIndex(record => record.id === 'r1')] = { ...records.s1.find(record => record.id === 'r1'), goal: 'Fix the keyboard overlap', updatedAt: 3 };
  await page.locator('.work-card[data-work-id="r1"] .work-card-goal').filter({ hasText: /^Fix the keyboard overlap$/ }).waitFor({ timeout: 9000 });
  // Status is a SYMBOL per step and per run, not a word; a different symbol for each state.
  assert.equal(await page.locator('.work-task-mark, .work-task .work-card-state').count(), 0, 'a step has no status word or glyph character, only its symbol (the head of a run names its state)');
  const icons = await page.locator('.work-card[data-work-id="r1"] .work-task').evaluateAll(rows => rows.map(row => [row.dataset.state, row.querySelector('svg.work-icon').dataset.icon]));
  assert.deepEqual(icons.slice(0, 2), [['completed', 'check'], ['running', 'spinner']], `symbols follow the state ${JSON.stringify(icons)}`);
  assert.equal(await page.locator('.work-card[data-work-id="long"] .work-task > svg.work-icon').getAttribute('data-icon'), 'cross', 'a failed step has its own symbol');
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-task[data-state="pending"] > svg.work-icon').getAttribute('data-icon'), 'circle', 'a waiting step an empty circle');
  assert.equal(await page.locator('.work-card[data-state="active"] > .work-card-head > svg.work-icon').first().getAttribute('data-icon'), 'spinner');
  assert.equal(await page.locator('.work-card[data-state="returned"] > .work-card-head > svg.work-icon').first().getAttribute('data-icon'), 'check');
  // The head of a run is TWO lines: model / reasoning + state, then the task summary (one line each, cut with an ellipsis).
  const head = await page.locator('.work-card[data-work-id="many"] .work-card-head').evaluate(node => { const lh = n => parseFloat(getComputedStyle(n).lineHeight); const t = s => node.querySelector(s); return { model: t('.work-card-model').textContent, state: t('.work-card-state').textContent, goal: t('.work-card-goal').textContent, modelLines: t('.work-card-model').getBoundingClientRect().height / lh(t('.work-card-model')), goalLines: t('.work-card-goal').getBoundingClientRect().height / lh(t('.work-card-goal')), top: t('.work-card-meta').getBoundingClientRect().bottom <= t('.work-card-goal').getBoundingClientRect().top + 1 }; });
  assert.deepEqual([head.model, head.state, head.goal, head.top], ['claude-sonnet-5-5 · high', 'running', 'Nine steps', true], `model/reasoning and state above the task ${JSON.stringify(head)}`);
  assert.ok(head.modelLines <= 1.05 && head.goalLines <= 1.05, `each head line is one line ${JSON.stringify(head)}`);
  // A run without a model of its own shows the model of its running step; one without any names its source.
  assert.equal(await page.locator('.work-card[data-work-id="r1"] .work-card-model').textContent(), 'gpt-6.1-sol · high');
  assert.equal(await page.locator('.work-card[data-work-id="r2"] .work-card-model').textContent(), 'Subagent');
  assert.equal(await page.locator('.work-card[data-work-id="r2"] .work-card-goal').textContent(), 'No task summary', 'the source is not said twice');
  for (const width of [1024, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    const model = page.locator('.work-card[data-work-id="many"] .work-card-model');
    const metrics = await model.evaluate(n => ({ scroll: n.scrollWidth, client: n.clientWidth }));
    assert.ok(metrics.scroll <= metrics.client, `model and reasoning fit at ${width}px: ${JSON.stringify(metrics)}`);
  }
  // An overlong goal stays ONE line in the head (the full text is in the detail).
  assert.equal(await page.locator('.work-card[data-work-id="long"] .work-card-goal').evaluate(n => n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).lineHeight) <= 1.05), true, 'a long goal is one line');
  // At most six step lines under the head; the running step stays among them; the rest is one "+N more" line that opens the detail.
  const many = page.locator('.work-card[data-work-id="many"]');
  assert.deepEqual(await many.locator('.work-task-label').allTextContents(), ['Step number 3', 'Step number 4', 'Step number 5', 'Step number 6', 'Step number 7', 'Step number 8'], 'six steps, the running one (8) included');
  assert.equal((await many.locator('.work-task-more-button').textContent()).trim(), '+5 more · show all', 'three hidden by the panel + two the agent did not send');
  assert.equal(await page.locator('.work-task').evaluateAll(rows => Math.max(...rows.map(n => n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).lineHeight)))) <= 1.05, true, 'a step is one line');
  const toolCount = page.locator('.work-panel-count');
  assert.equal((await toolCount.textContent()).trim(), 'Tool calls: 2 running · 8/13 done');
  // The same poll returns both legacy Orders and a real Job. Only the Job is rendered.
  records.s1.unshift({ id: 'active-order', kind: 'order', source: 'order', state: 'open', orderId: 'active-order', actions: ['stop'], goal: 'Legacy Order with a plan', updatedAt: 12, hiddenTasks: 0, tasks: [] }, { id: 'active-job', kind: 'order', source: 'order', state: 'active', orderId: 'active-job', backgroundJob: true, goal: 'Background Job with a plan', updatedAt: 12, hiddenTasks: 0, tasks: [{ id: 'plan', label: 'Stored plan item', state: 'running' }] });
  const activeOrder = page.locator('.work-card[data-work-id="active-job"]');
  await accordion('Open jobs').locator('summary').filter({ hasText: '(1)' }).waitFor({ timeout: 9000 });
  await accordion('Open jobs').locator('summary').click();
  await activeOrder.waitFor({ timeout: 9000 });
  assert.equal(await panel.getByText(/open orders|recently closed orders/i).count(), 0);
  assert.equal(await panel.locator('[data-work-id="active-order"], [data-work-id="unresolved-order"]').count(), 0);
  assert.equal(await activeOrder.locator('.work-task > svg.work-icon').getAttribute('data-icon'), 'dot');
  assert.equal((await toolCount.textContent()).trim(), 'Tool calls: 2 running · 8/13 done', 'plan items do not change the live tool count');
  await activeOrder.click();
  const orderDetail = inline;
  await orderDetail.getByText('plan item in progress', { exact: true }).waitFor({ timeout: 4000 });
  assert.equal(await orderDetail.locator('.work-detail-step > svg.work-icon').getAttribute('data-icon'), 'dot');
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.locator('.panel-dock').getByRole('button', { name: 'Hide Jobs', exact: true }).getAttribute('aria-pressed'), 'true');
  await orderDetail.getByRole('button', { name: 'Pause', exact: true }).click();
  await orderDetail.getByText('Job paused.', { exact: true }).waitFor({ timeout: 9000 });
  assert.deepEqual(sentCommands.at(-1), ['s1', '/jobs pause active-job']);
  await closeInline();
  await page.locator('.panel-dock').getByRole('button', { name: /^Show the Agents panel/ }).click();
  records.s1.splice(0, 3);
  await activeOrder.waitFor({ state: 'detached', timeout: 9000 });
  // A finished run (no step running, nothing waiting) shows how it ENDED: its newest steps, not its first ones.
  records.s1.unshift({ id: 'fin', source: 'turn', state: 'returned', goal: 'Finished with many calls', updatedAt: 9, hiddenTasks: 0, tasks: Array.from({ length: 10 }, (_, i) => ({ id: 'f' + i, label: 'Call ' + (i + 1), state: 'completed' })) });
  await page.locator('.work-card[data-work-id="fin"]').waitFor({ timeout: 9000 });
  assert.deepEqual(await page.locator('.work-card[data-work-id="fin"] .work-task-label').allTextContents(), ['Call 5', 'Call 6', 'Call 7', 'Call 8', 'Call 9', 'Call 10'], 'the newest six of a finished run');
  records.s1.shift();
  await page.locator('.work-card[data-work-id="fin"]').waitFor({ state: 'detached', timeout: 9000 });   // the next poll no longer lists it
  // "+5 more · show all" opens the detail with EVERY step of that run (not only the six of the column).
  await many.locator('.work-task-more-button').click();
  const everything = inline; await everything.waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await everything.locator('.work-detail-step').count(), 9, 'all nine steps are in the detail');
  assert.match(await everything.locator('.work-detail-head').textContent(), /claude-sonnet-5-5 · high/, 'the detail names the model too');
  await closeInline();
  // The detail of the agent's own turn opens a step: what it was asked and what it ANSWERED (the chat no longer shows tool output).
  records.s1.unshift({ id: 'tools', source: 'turn', state: 'active', goal: 'The turn', updatedAt: 9, hiddenTasks: 0, tasks: [{ id: 'call1', label: 'bash: npm test', state: 'completed' }, { id: 'cut', label: 'bash: long', state: 'completed' }, { id: 'gone', label: 'bash: old', state: 'completed' }] });
  await page.locator('.work-card[data-work-id="tools"]').waitFor({ timeout: 9000 });
  await page.locator('.work-card[data-work-id="tools"]').click();
  const turn = inline; await turn.waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await turn.locator('.work-detail-step-open').count(), 3, 'every step of the turn can be opened');
  await turn.locator('.work-detail-step-open').first().click();
  await turn.locator('.work-detail-output-text').first().waitFor({ timeout: 4000 });
  assert.deepEqual(await turn.locator('.work-detail-output-text').allTextContents(), ['npm test -- --reporter=dot', '<b>12 passed</b>\nline two'], 'the command and the real output, shown as TEXT (no markup)');
  assert.equal(await turn.locator('.work-detail-output b').count(), 0, 'output is never interpreted as HTML');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-step.png') });
  assert.deepEqual([stepAsks.at(-1).streamId, stepAsks.at(-1).callId, stepAsks.at(-1).runId], ['s1', 'call1', 'tools'], 'the right step of the right chat is asked');
  await page.waitForTimeout(4500);   // two polls redraw the detail: the opened step stays open
  assert.equal(await turn.locator('.work-detail-output-text').count(), 2, 'an opened step stays open after the detail was redrawn by a poll');
  assert.equal(await turn.locator('.work-detail-step-open').first().getAttribute('aria-expanded'), 'true');
  await turn.locator('.work-detail-step-open').nth(1).click(); await turn.getByText('The output was cut off.').waitFor({ timeout: 4000 });
  await turn.locator('.work-detail-step-open').nth(2).click(); await turn.getByText('The agent no longer has this step.').waitFor({ timeout: 4000 });
  await turn.locator('.work-detail-step-open').first().click();
  assert.equal(await turn.locator('.work-detail-step-open').first().getAttribute('aria-expanded'), 'false', 'a second click closes it');
  await closeInline();
  records.s1.shift();
  await page.locator('.work-card[data-work-id="tools"]').waitFor({ state: 'detached', timeout: 9000 });
  assert.equal(await accordion('Past runs').locator('.work-card[data-state="returned"]').count(), 6, 'all retained finished runs are in the accordion');
  // A click on a run opens its DETAIL: the full goal, every step in full with state and model - what the narrow column cuts off.
  await page.locator('.work-card[data-work-id="long"]').click();
  const dialog = inline;
  await dialog.waitFor({ state: 'visible', timeout: 4000 });
  const full = await dialog.evaluate(node => ({ goal: node.querySelector('.work-detail-goal')?.textContent, steps: [...node.querySelectorAll('.work-detail-step')].map(step => ({ label: step.querySelector('.work-detail-step-label').textContent, meta: step.querySelector('.work-detail-step-meta').textContent, state: step.dataset.state, icon: step.querySelector('svg.work-icon')?.dataset.icon })), state: node.matches('.work-detail') ? node.dataset.state : node.querySelector('.work-detail')?.dataset.state, truncated: [...node.querySelectorAll('.work-detail-goal, .work-detail-step-label')].some(n => n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().height < 18) }));
  assert.ok(full.goal.endsWith('a second process for it'), `the detail shows the goal in FULL: ${full.goal}`);
  assert.deepEqual(full.steps.map(step => [step.label.endsWith('before changing anything at all'), step.meta, step.state, step.icon]), [[true, 'failed', 'failed', 'cross']], `every step in full with state ${JSON.stringify(full.steps)}`);
  assert.equal(full.state, 'active');
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-detail.png') });
  // The model of a step is readable there (not only in a tooltip).
  await closeInline();
  await page.locator('.work-card[data-work-id="r1"] .work-card-head').focus(); await page.keyboard.press('Enter');   // the keyboard opens it too
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.work-detail-step[data-state="running"] .work-detail-step-meta').textContent(), /running · gpt-6\.1-sol · high/, 'the model is shown in the detail');
  assert.equal(await dialog.locator('.work-detail-step').count(), 3, 'all steps of the run');
  await assertTurning(dialog.locator('.work-detail-step[data-state="running"] > .work-icon'));
  // While open it follows the agent: a new step arrives without reopening.
  records.s1[0].tasks.push({ id: 'z', label: 'Appeared while the detail was open', state: 'running' });
  await dialog.locator('.work-detail-step-label', { hasText: 'Appeared while the detail was open' }).waitFor({ timeout: 9000 });
  // A run that disappears says so instead of showing stale data.
  const keep = records.s1.splice(0, 1)[0];
  await dialog.locator('.work-detail-gone').waitFor({ timeout: 9000 });
  records.s1.unshift(keep); records.s1[0].tasks.pop();
  await closeInline();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.locator('.work-card[data-work-id="r1"]').click(); await dialog.waitFor({ state: 'visible' });
  await page.evaluate(() => document.getElementById('new').click());           // leaves the chat WITHOUT touching the dialog
  await dialog.waitFor({ state: 'hidden', timeout: 3000 });
  await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click(); await panel.waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('.panel-dock').getByRole('button', { name: 'Show Crons', exact: true }).click();
  await panel.getByRole('button', { name: 'Report', exact: true }).click();
  await panel.getByRole('button', { name: 'Pause', exact: true }).click();
  await panel.getByText('Schedule paused.', { exact: true }).waitFor({ timeout: 9000 });
  assert.deepEqual(sentCommands.at(-1), ['s1', '/cron pause Report']);
  assert.equal(await panel.getByText(/Report · completed/).isVisible(), true);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.locator('.panel-dock').getByRole('button', { name: /^Show the Agents panel/ }).click();
  // The panel can be folded; the chat gets the room back.
  await page.locator('.panel-dock').getByRole('button', { name: /^Hide the Agents panel/ }).click();
  assert.equal(await page.locator('.work-card').count(), 0); box = await geometry();
  assert.equal(await panel.isVisible(), false, 'folded: nothing of the panel remains, no bar, no tab');
  await page.locator('.panel-dock').getByRole('button', { name: /^Show the Agents panel/ }).click(); assert.ok(await page.locator('.work-card').count() > 0);
  // Updates arrive without reload: a new task on the next poll.
  records.s1[0].tasks.push({ id: 'd', label: 'Verify live', state: 'pending' });
  await page.locator('.work-task-label', { hasText: 'Verify live' }).waitFor({ timeout: 9000 });
  // Switching to the quiet chat while a slow answer for the busy chat is outstanding must NOT show the old chat's work.
  delaySlow = true; records.s1[0].tasks.push({ id: 'e', label: 'LATE ANSWER', state: 'pending' });
  // Wait until a (slow) request for the busy chat is really in flight, only then switch away.
  for (let i = 0; i < 80 && held === 0; i++) await page.waitForTimeout(100);
  assert.ok(held > 0, 'a slow request for the busy chat is in flight');
  await page.getByRole('button', { name: 'Quiet chat', exact: true }).first().click();
  await page.waitForTimeout(2500);
  assert.equal(await panel.getByText('No active chat turn').isVisible(), true, 'the quiet chat shows idle Main');
  assert.equal(await page.locator('.work-task-label', { hasText: 'LATE ANSWER' }).count(), 0, 'a late answer of the previous chat is dropped');
  // No polling while the chat is closed (home).
  const before = workCalls; await page.waitForTimeout(5000); assert.ok(workCalls - before <= 2, `quiet chat polls rarely: ${workCalls - before}`);
  // Narrow screen: below the chat, not squeezed beside it.
  delaySlow = false; held = 0; await page.getByRole('button', { name: 'Busy chat', exact: true }).first().click(); await panel.waitFor({ state: 'visible' });
  await page.setViewportSize({ width: 760, height: 820 }); await page.waitForTimeout(250);
  box = await geometry();
  assert.ok(box.panel.left >= 0 && box.panel.right <= 760 + 1, `narrow: the panel is on screen ${JSON.stringify(box)}`);
  assert.ok(box.panel.bottom <= box.chat.top + 1 || box.panel.top >= box.chat.bottom - 1, `narrow: the panel is above or below the chat, not beside it ${JSON.stringify(box)}`);
  assert.ok(box.chat.height > 250, `narrow: the chat keeps a usable height ${JSON.stringify(box)}`);
  // Leaving the chat for the new-chat view closes the panel and stops polling.
  await page.setViewportSize({ width: 1280, height: 820 }); await page.waitForTimeout(250);
  await page.evaluate(() => document.getElementById('new').click());
  await page.waitForTimeout(300); assert.equal(await panel.isHidden(), true, 'no panel outside a chat');
  const left = workCalls; await page.waitForTimeout(5500); assert.equal(workCalls, left, 'no polling outside a chat');
  // A narrow screen from the start: the panel is folded (only its bar), sits ABOVE the chat and leaves the chat most of the height.
  const narrow = await browser.newPage({ viewport: { width: 390, height: 780 } }); narrow.on('pageerror', error => errors.push(error.message));
  await narrow.goto(origin); await narrow.locator('.workspace-screen .nav-toggle:visible').first().click(); await narrow.getByRole('button', { name: 'Busy chat', exact: true }).first().click();
  // Folded at first: NO bar is left behind, only the symbol row (same symbols as the wide dock) above the chat.
  await narrow.locator('.panel-dock').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await narrow.locator('.work-card').count(), 0, 'narrow: folded at first');
  assert.equal(await narrow.locator('.work-panel').isVisible(), false, 'narrow: a folded panel leaves no bar');
  const nb = await narrow.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(); return { dock: r('.panel-dock'), chat: r('.workspace-chat-column'), inner: innerHeight }; });
  assert.ok(nb.dock.bottom <= nb.chat.top + 1, `narrow: the symbols sit above the chat ${JSON.stringify(nb)}`);
  assert.ok(nb.dock.height < 56, `narrow: one slim row ${nb.dock.height}`);
  assert.ok(nb.chat.bottom <= nb.inner + 1 && nb.chat.height > 450, `narrow: chat fully on screen with room ${JSON.stringify(nb)}`);
  await narrow.locator('.panel-dock').getByRole('button', { name: /^Show the Agents panel/ }).click(); await narrow.locator('.work-panel').waitFor({ state: 'visible' });
  assert.ok(await narrow.locator('.work-card').count() > 0, 'narrow: can be unfolded');
  const open = await narrow.evaluate(() => { const r = s => document.querySelector(s).getBoundingClientRect(); return { panel: r('.work-panel'), chat: r('.workspace-chat-column'), inner: innerHeight }; });
  assert.ok(open.chat.bottom <= open.inner + 1 && open.chat.height > 250, `narrow, unfolded: chat still on screen ${JSON.stringify(open)}`);
  if (mode !== 'legacy') {
    // A dispatch is ONE checklist of its sub-tasks under the main thread: step number, then role · model, ordered by step.
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.getByRole('button', { name: 'Dispatch chat', exact: true }).first().click();
    const dispatch = page.locator('.work-dispatch[data-dispatch-id="d0d0d0d0-1111-2222-3333-444444444444"]');
    await dispatch.waitFor({ timeout: 9000 });
    await assertTurning(dispatch.locator('[data-work-id="run-step2"] > .work-dispatch-open > .work-icon'));
    const calls = dispatch.locator('[data-work-id="run-step2"] .work-dispatch-tools .work-task-label');
    assert.deepEqual(await calls.allTextContents(), ['bash','read']);
    assert.equal((await toolCount.textContent()).trim(), 'Tool calls: 1 running · 1/2 done');
    assert.equal(await dispatch.locator('[data-planned] .work-dispatch-tools').count(), 0);
    const rows = await dispatch.locator('.work-dispatch-step').evaluateAll(rows => rows.map(row => [row.querySelector('.work-task-label').textContent, row.querySelector('.work-dispatch-role').textContent, row.dataset.state]));
    if (process.argv.includes('--plan')) {
      // With the Dispatcher's plan: what each step does, and the not-yet-started step with the role the Dispatcher chose for it.
      assert.deepEqual(rows, [['Step 1: List the importer files', 'simple · claude-haiku-5-5', 'completed'], ['Step 2: Rewrite the parser', 'high · claude-opus-5-5', 'running'],
        ['Step 3: Run the importer tests and fix failures', 'medium', 'pending']]);
      assert.equal(await dispatch.locator('.work-card-goal').textContent(), 'Modernise the importer');
      assert.equal(await dispatch.locator('.work-card-model').textContent(), 'Dispatcher · sequential');
      assert.equal(await dispatch.locator('.work-card-state').textContent(), '1/3 sub-tasks done');
      if (process.env.WORK_PANEL_SCREENSHOT) await dispatch.screenshot({ path: process.env.WORK_PANEL_SCREENSHOT });
      // A dispatch whose runs all ended is not active because of a planned step that never started; archived steps are counted.
      const finished = page.locator('.work-dispatch[data-dispatch-id="e0e0e0e0-1111-2222-3333-444444444444"]');
      assert.notEqual(await finished.getAttribute('data-state'), 'active');
      assert.equal(await finished.locator('.work-card-state').textContent(), '3/4 sub-tasks done');
    } else {
      assert.deepEqual(rows, [['Step 1', 'simple · claude-haiku-5-5', 'completed'], ['Step 2', 'high · claude-opus-5-5', 'running']]);
      assert.equal(await dispatch.locator('.work-card-state').textContent(), '1/2 sub-tasks done');
    }
    assert.equal(await page.locator('.work-card[data-work-id^="run-step"]').count(), 0, 'sub-task runs (and older attempts) are not repeated as separate cards');
    const current = records.s3.find(record => record.id === 'run-step2');
    records.s3.push({ ...current, id: 'old-attempt', updatedAt: 1, tasks: [{ id:'old', label:'obsolete', state:'running' }] });
    current.dispatchStatus = { phase:'held', causeStep:1 };
    current.tasks.push(...['check', 'verify', 'test'].map(label => ({ id:label, label, state:'running' })));
    await dispatch.getByText('+2 more · 1 running', { exact:true }).waitFor({ timeout:9000 });
    assert.deepEqual(await calls.allTextContents(), ['bash','check','verify']);
    assert.match(await dispatch.textContent(), /Waiting on step 1 · Assessment stalled/);
    assert.equal((await toolCount.textContent()).trim(), 'Tool calls: 4 running · 1/5 done');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await dispatch.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.setViewportSize({ width: 1400, height: 900 });
    await dispatch.locator('.work-dispatch-step[data-work-id="run-step2"] button').focus(); await page.keyboard.press('Space');
    await page.locator('.work-panel-inline:not([hidden])').waitFor({ timeout: 5000 });
    const order = await page.evaluate(() => [...document.querySelectorAll('.work-panel-body > *')].map(node => node.classList.contains('work-dispatch') ? 'dispatch' : node.dataset.workId ?? node.textContent.trim()));
    assert.ok(order.indexOf('main3') < order.indexOf('dispatch'), `the checklist sits under the main thread ${JSON.stringify(order)}`);
  }
  assert.deepEqual(errors, []); console.log('work panel ok');
 }
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
