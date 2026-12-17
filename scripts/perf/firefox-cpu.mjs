// Reproducible CPU / DOM-work measurement of the chat view in a real (throw-away) Firefox.
// Same mock agent, same data and same timing for every run; only the served bundle differs:
//   node scripts/perf/firefox-cpu.mjs --assets dist/public --label after --seconds 60 --scenarios idle,collapsed,stream,hidden
// Never touches a personal browser profile: Playwright starts Firefox with a fresh temporary profile.
// Measured per scenario (after a warm-up, over the same window):
//  - CPU time of the Firefox content main thread (Gecko profiler threadCPUDelta) and of all Firefox processes (ps)
//  - DOM mutations (MutationObserver records / added + removed nodes), layout reads (getBoundingClientRect calls)
//  - Reflow / style-flush markers of the content main thread, work polls and chat reads seen by the agent
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { firefox } from 'playwright';
import { createDashboard } from '../../server/server.mjs';

const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : fallback; };
const assets = resolve(arg('assets', 'dist/public')) + '/';
const label = arg('label', 'run'), seconds = Number(arg('seconds', 60)), warmup = Number(arg('warmup', 8));
const scenarios = arg('scenarios', 'idle,collapsed,stream,hidden').split(',');
const out = arg('out', `/tmp/webui-perf-${label}.json`);

// ---- deterministic data -------------------------------------------------------------------------
const T0 = Date.UTC(2026, 11, 16, 8, 0, 0);
const paragraph = i => `Message ${i}: the deployment step **${i % 7}** finished. See \`service-${i % 13}\` and the [log](https://example.invalid/${i}).`;
const historyMessage = i => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', at: T0 + i * 60000,
  text: i % 2 ? `${paragraph(i)}\n\n- item one ${i}\n- item two\n- item three\n\n\`\`\`js\nconst value${i} = compute(${i});\nconsole.log(value${i});\n\`\`\`\n\n${paragraph(i + 1)}` : paragraph(i) });
const baseHistory = Array.from({ length: 250 }, (_, i) => historyMessage(i));
const task = (id, label, state) => ({ id, label, state });
const workRecords = () => [
  { id: 'main', source: 'main', state: 'active', goal: 'Investigate the Firefox CPU load', updatedAt: T0, model: 'homelab/claude-opus-5-5', reasoning: 'high', hiddenTasks: 3, tasks: Array.from({ length: 9 }, (_, i) => task(`t${i}`, `Step ${i + 1} of the investigation`, i < 6 ? 'completed' : i === 6 ? 'running' : 'pending')) },
  ...Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, source: 'worker', dispatchId: `d000000${i % 2}-1111-2222-3333-444444444444`, step: i, role: 'medium', model: 'anthropic/claude-sonnet-5-5', state: i < 3 ? 'active' : 'returned', goal: `Worker task ${i}`, updatedAt: T0 - i * 1000, hiddenTasks: 0, tasks: [task('a', 'Read the code', 'completed'), task('b', 'Change it', i < 3 ? 'running' : 'completed')] })),
  ...Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, source: 'subagent', state: 'active', goal: `Subagent ${i}`, updatedAt: T0 - i, hiddenTasks: 0, tasks: [task('x', 'Search', 'running')] })),
  ...Array.from({ length: 24 }, (_, i) => ({ id: `old${i}`, source: i % 2 ? 'router' : 'subagent', state: i % 5 ? 'returned' : 'failed', goal: `Finished run ${i}`, updatedAt: T0 - 3600000 - i * 60000, hiddenTasks: 0, tasks: [task('o', `Old step ${i}`, 'completed')] })),
  ...Array.from({ length: 4 }, (_, i) => ({ id: `job${i}`, backgroundJob: true, source: 'main', state: 'open', jobState: i ? 'scheduled' : 'running', goal: `Background job ${i}`, updatedAt: T0 - i, hiddenTasks: 0, tasks: [] })),
];

// ---- mock agent ---------------------------------------------------------------------------------
const counters = { work: 0, read: 0, changes: 0, other: 0 };
let history = [...baseHistory], seq = 0, live = '', busy = false;
const clients = new Set();
const push = (kind, data) => {
  if (kind === 'text.delta') live += data.delta;
  if (kind === 'entry.appended') { history.push(data.message); live = ''; }
  if (kind === 'turn.status') { busy = data.busy; if (!busy) live = ''; }
  const envelope = { v: 1, epoch: 'perf', session: 'chat', seq: ++seq, kind, data };
  for (const client of clients) client.send(JSON.stringify({ type: 'event', agentId: 'peer', envelope }));
};
const features = ['work-list-v1', 'work-step-v1', 'background-jobs-v1', 'run-control-v1'];
function answer(capability, input) {
  if (capability === 'projects') return { projects: [], features };
  if (capability === 'activity') return { streams: [] };
  if (capability === 'streams' || input?.action === 'list') return { streams: [{ id: 'chat', title: 'Perf chat', projectId: null }], features };
  if (input?.action === 'work') { counters.work++; return { records: workRecords() }; }
  if (input?.action === 'changes') { counters.changes++; return { epoch: 'perf', events: [] }; }
  if (input?.action === 'read') { counters.read++; return { id: 'chat', title: 'Perf chat', busy, messages: history.slice(-200), activity: busy ? { text: live, tools: { bash: 1 } } : null, stream: { epoch: 'perf', session: 'chat', seq } }; }
  counters.other++; return {};
}
const backend = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  if (url.pathname === '/api/auth') return json({ required: false, authenticated: true });
  if (url.pathname === '/api/state') return json({ agent: 'Central', chats: [], backends: { workspaces: 1 } });
  if (url.pathname === '/api/preferences') return json({ theme: 'green', mode: 'system', hidden: [], name: '' });
  if (url.pathname === '/api/workspace/capabilities') return json({ workspaces: 1, 'agent-hub': 1, 'local-agent': false, 'browser-live-v1': 1, 'browser-stream-v1': 1 });
  if (url.pathname === '/api/workspace/state') return json({ agent: 'Central', streams: [], projects: [], settings: {} });
  if (url.pathname === '/api/workspace/agents') return json({ agents: [{ id: 'peer', name: 'Hayate', capabilities: ['projects', 'streams', 'messages', 'activity'] }] });
  if (url.pathname === '/api/workspace/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
  if (url.pathname === '/api/workspace/agents/peer/read') return json(answer(url.searchParams.get('capability'), JSON.parse(url.searchParams.get('input') ?? '{}')));
  if (url.pathname === '/api/workspace/agents/peer/request' && req.method === 'POST') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    return json(answer(body.capability, body.input));
  }
  res.writeHead(404); res.end('{}');
});
const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'hayate.workspace.v1' });
backend.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, client => { clients.add(client); client.once('close', () => clients.delete(client)); }));
await new Promise(done => backend.listen(0, '127.0.0.1', done));
const reserve = createServer(); await new Promise(done => reserve.listen(0, '127.0.0.1', done)); const port = reserve.address().port; await new Promise(done => reserve.close(done));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}`, assets });

// ---- process CPU (ps, all Firefox processes of this run) -----------------------------------------
const cpuOf = text => { const [rest, frac = '0'] = text.split('.'); const parts = rest.split(':').map(Number); let s = 0; for (const p of parts) s = s * 60 + p; return s + Number(`0.${frac}`); };
function processCpu(root) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,time=,command='], { encoding: 'utf8' }).split('\n').filter(Boolean).map(line => { const [pid, ppid, time, ...cmd] = line.trim().split(/\s+/); return { pid: +pid, ppid: +ppid, cpu: cpuOf(time), command: cmd.join(' ') }; });
  const tree = new Set([root]); let grew = true;
  while (grew) { grew = false; for (const row of rows) if (!tree.has(row.pid) && tree.has(row.ppid)) { tree.add(row.pid); grew = true; } }
  let total = 0, content = 0;
  for (const row of rows) if (tree.has(row.pid)) { total += row.cpu; if (/-isForBrowser|\btab\b/.test(row.command) && row.pid !== root) content += row.cpu; }
  return { total, content };
}

// ---- Gecko profile: content main thread CPU and reflow/style markers in a time window ------------
function profileWindow(file, windows) {
  const profile = JSON.parse(readFileSync(file, 'utf8'));
  const result = Object.fromEntries(Object.keys(windows).map(name => [name, { cpuMs: 0, reflows: 0, styles: 0, reflowMs: 0, stylesMs: 0, paints: 0 }]));
  const visit = (proc) => {
    const strings = proc.shared?.stringArray;
    for (const thread of proc.threads ?? []) {
      if (thread.name !== 'GeckoMain' || thread.processType !== 'tab') continue;
      const words = thread.stringTable ?? thread.stringArray ?? strings, base = proc.meta.startTime;
      const samples = thread.samples, ti = samples.schema.time, ci = samples.schema.threadCPUDelta;
      const markers = thread.markers, ni = markers.schema.name, si = markers.schema.startTime, ei = markers.schema.endTime;
      for (const [name, [from, to]] of Object.entries(windows)) {
        const into = result[name];
        for (const row of samples.data) { const at = base + row[ti]; if (at > from && at <= to) into.cpuMs += (row[ci] ?? 0) / 1000; }
        for (const row of markers.data) {
          const at = base + (row[si] ?? row[ei] ?? 0); if (at < from || at > to) continue;
          const word = words[row[ni]] ?? '', length = Number.isFinite(row[ei]) && Number.isFinite(row[si]) && row[ei] >= row[si] ? row[ei] - row[si] : 0;
          if (/^Reflow/.test(word)) { into.reflows++; into.reflowMs += length; }
          else if (word === 'Styles') { into.styles++; into.stylesMs += length; }
          else if (/^(Paint|RefreshDriverTick)$/.test(word)) into.paints++;
        }
      }
    }
    for (const child of proc.processes ?? []) visit(child);
  };
  visit(profile);
  for (const value of Object.values(result)) for (const key of Object.keys(value)) value[key] = Math.round(value[key] * 10) / 10;
  return result;
}

// ---- in-page counters ---------------------------------------------------------------------------
const pageCounters = () => {
  let hidden = false;
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
  window.__setHidden = flag => { hidden = flag; document.dispatchEvent(new Event('visibilitychange')); };
  const stats = window.__perf = { records: 0, added: 0, removed: 0, attributes: 0, text: 0, rects: 0 };
  const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () { stats.rects++; return rect.call(this); };
  const observe = () => new MutationObserver(list => { for (const record of list) { stats.records++; stats.added += record.addedNodes.length; stats.removed += record.removedNodes.length; if (record.type === 'attributes') { stats.attributes++; const where = `${record.target.localName}.${String(record.target.className?.baseVal ?? record.target.className ?? '').split(' ')[0]}@${record.attributeName}`; (stats.attrWhere ??= {})[where] = (stats.attrWhere[where] ?? 0) + 1; } if (record.type === 'characterData') stats.text++; } })
    .observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  if (document.documentElement) observe(); else document.addEventListener('DOMContentLoaded', observe);
};

const profileFile = `/tmp/webui-perf-${label}-${process.pid}.json`;
rmSync(profileFile, { force: true });
const server = await firefox.launchServer({ headless: true, env: { ...process.env, MOZ_PROFILER_STARTUP: '1', MOZ_PROFILER_STARTUP_FEATURES: 'cpu,nostacksampling', MOZ_PROFILER_STARTUP_INTERVAL: '5', MOZ_PROFILER_STARTUP_ENTRIES: '20000000', MOZ_PROFILER_SHUTDOWN: profileFile } });
const browserPid = server.process().pid;
const browser = await firefox.connect(server.wsEndpoint());
const results = {}, windows = {};
const sleep = ms => new Promise(done => setTimeout(done, ms));
try {
  for (const scenario of scenarios) {
    history = [...baseHistory]; live = ''; busy = false;
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await context.addInitScript(pageCounters);
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.getByRole('button', { name: 'Perf chat', exact: true }).first().click();
    await page.locator('.work-card').first().waitFor({ timeout: 15000 });
    for (let i = 0; i < 100 && !clients.size; i++) await sleep(50);
    // Folded the way the operator folds it: the dock's Agents symbol (the panel's own toggle is not shown in this layout).
    if (scenario === 'collapsed') { await page.getByRole('button', { name: /^Hide the Agents panel/ }).first().click(); await page.locator('.work-panel.is-collapsed').waitFor({ state: 'attached' }); }
    let streamer;
    if (scenario === 'stream') {
      // ~25 deltas per second, a tool status every 2 s, a finished answer every 15 s (then the next turn starts).
      let n = 0;
      push('turn.status', { busy: true });
      streamer = setInterval(() => {
        n++;
        push('text.delta', { delta: `word${n} ${n % 12 ? '' : '\n\n'}` });
        if (n % 50 === 0) push('tool.status', { id: `tool${n}`, name: 'bash', status: n % 100 ? 'running' : 'done' });
        if (n % 375 === 0) {
          push('message.end', { role: 'assistant' });
          push('entry.appended', { message: { id: `a${n}`, role: 'assistant', text: live || 'done', at: Date.now() } });
          push('turn.status', { busy: true });
        }
      }, 40);
    }
    if (scenario === 'hidden') await page.evaluate(() => window.__setHidden(true));
    // Diagnosis only: the same visible panel without its running-state spinners.
    const css = scenario === 'idle-nospin' ? '.work-icon { animation: none !important; }' : scenario === 'idle-steps' ? '.work-icon { animation-timing-function: steps(8) !important; }' : scenario === 'idle-layer' ? '.work-icon { will-change: transform; }' : scenario === 'idle-rest' ? '.work-icon { animation-name: diag-rest !important; animation-duration: 3s !important; } @keyframes diag-rest { 0% { transform: rotate(0) } 33%, 100% { transform: rotate(360deg) } }' : scenario === 'idle-pulsewrap' ? '.work-icon { animation: none !important; } .diag-spin { display: inline-flex; flex: none; animation: diag-pulse 1.6s ease-in-out infinite alternate; } @keyframes diag-pulse { from { opacity: 1 } to { opacity: .35 } }' : scenario === 'idle-wrap2' ? '.work-icon { animation: none !important; } .diag-spin { display: inline-block; flex: none; width: 14px; height: 14px; will-change: transform; animation: work-spin 1s linear infinite; }' : scenario === 'idle-slowpulse' ? '.work-icon { animation-name: diag-pulse !important; animation-duration: 2s !important; animation-direction: alternate !important; animation-timing-function: ease-in-out !important; } @keyframes diag-pulse { from { opacity: 1 } to { opacity: .35 } }' : scenario === 'idle-wrap' ? '.work-icon { animation: none !important; } .diag-spin { display: inline-flex; flex: none; animation: work-spin 1s linear infinite; }' : scenario === 'idle-pulse' ? '.work-icon { animation-name: diag-pulse !important; animation-direction: alternate !important; } @keyframes diag-pulse { from { opacity: 1 } to { opacity: .35 } }' : scenario === 'idle-onlymain' ? '.work-panel-body .work-icon { animation: none !important; }' : scenario === 'idle-one' ? '.work-icon { animation: none !important; } .work-card-main > .work-card-head > .work-icon { animation: work-spin 1s linear infinite !important; }' : '';
    if (css) await page.evaluate(text => { const sheet = new CSSStyleSheet(); sheet.replaceSync(text); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }, css);
    // Diagnosis only: the running symbols inside a rotating HTML wrapper (re-applied after every panel render).
    if (scenario.startsWith('idle-wrap') || scenario === 'idle-pulsewrap') await page.evaluate(() => { const wrap = () => { for (const icon of document.querySelectorAll('[data-state="running"] > .work-icon, [data-state="active"] > .work-card-head > .work-icon')) { if (icon.parentElement.classList.contains('diag-spin')) continue; const span = document.createElement('span'); span.className = 'diag-spin'; icon.replaceWith(span); span.append(icon); } }; wrap(); setInterval(wrap, 200); });
    await sleep(warmup * 1000);
    const before = { ...counters }, cpu0 = processCpu(browserPid), page0 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__perf)));
    const from = Date.now();
    await sleep(seconds * 1000);
    const to = Date.now();
    const cpu1 = processCpu(browserPid), page1 = await page.evaluate(() => JSON.parse(JSON.stringify(window.__perf)));
    clearInterval(streamer);
    if (scenario === 'stream') push('turn.status', { busy: false });
    windows[scenario] = [from, to];
    results[scenario] = {
      seconds: Math.round((to - from) / 100) / 10,
      firefoxCpuS: Math.round((cpu1.total - cpu0.total) * 100) / 100,
      contentProcCpuS: Math.round((cpu1.content - cpu0.content) * 100) / 100,
      ...Object.fromEntries(Object.keys(page1).filter(key => key !== 'attrWhere').map(key => [`dom_${key}`, page1[key] - page0[key]])),
      attrWhere: Object.entries(page1.attrWhere ?? {}).map(([where, n]) => [where, n - (page0.attrWhere?.[where] ?? 0)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 6),
      workPolls: counters.work - before.work, chatReads: counters.read - before.read, changeReads: counters.changes - before.changes,
      errors,
    };
    console.log(label, scenario, JSON.stringify(results[scenario]));
    await context.close();
    await sleep(1500);
  }
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
  dashboard.close?.(); backend.close(); wss.close();
}
for (let i = 0; i < 100; i++) { try { readFileSync(profileFile, { flag: 'r' }); break; } catch { await sleep(200); } }
try {
  const gecko = profileWindow(profileFile, windows);
  for (const [scenario, value] of Object.entries(gecko)) results[scenario].gecko = value;
  rmSync(profileFile, { force: true });
} catch (error) { console.error('profile unavailable:', error.message); }
writeFileSync(out, JSON.stringify({ label, assets, seconds, results }, null, 1));
for (const [scenario, value] of Object.entries(results)) console.log(label, scenario, 'gecko', JSON.stringify(value.gecko));
process.exit(0);
