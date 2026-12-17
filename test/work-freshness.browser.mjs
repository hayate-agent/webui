import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

// The Agents panel must not keep showing a run as current when the agent stops answering (restart, lost link): after a few failed polls it
// says so and the run is marked 'last seen'; when the agent answers again the panel is fresh again.
const mode = 'new'; let agent = 'up';
const asked = [], held = [];
const worker = { id: 'worker', source: 'worker', dispatchId:'d', step:0, role:'high', state:'active', tasks:[{id:'a',label:'read',state:'running'}] };
const record = { id: 'turn', source: 'turn', state: 'active', goal: 'Run the tests', updatedAt: 5, hiddenTasks: 0, tasks: [{ id: 'b', label: 'bash: npm test', state: 'completed' }] };
const backend = createServer((req, res) => {
 res.setHeader('content-type', 'application/json');
 const out = (value, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
 const url = new URL(req.url, 'http://x');
 if (url.pathname === '/api/auth') return out({ required: false, authenticated: true });
 if (url.pathname === '/api/state') return out({ agent: 'Peter', backends: { workspaces: 1 }, chats: [] });
 if (url.pathname === '/api/preferences') return out({ theme: 'green', mode: 'system', hidden: [], name: '' });
 if (url.pathname === '/api/workspace/capabilities') return out({ workspaces: 1, 'agent-hub': 1, 'local-agent': true, 'project-creation': true, ...(mode === 'new' ? { 'local-work-v1': 1, 'local-work-step-v1': 1 } : mode === 'nostep' ? { 'local-work-v1': 1 } : {}) });
 if (url.pathname === '/api/workspace/agents') return out({ agents: [] });
 if (url.pathname === '/api/workspace/state') return out({ agent: 'Peter', projects: [], streams: [{ id: 'c1', title: 'Peter chat', projectId: null, updatedAt: 1, completed: 0, read: 0, activity: null }, { id: 'c2', title: 'Quiet chat', projectId: null, updatedAt: 0, completed: 0, read: 0, activity: null }], settings: {} });
 if (url.pathname === '/api/workspace/streams/c1/work') { asked.push(url.pathname); if (agent === 'down') return out({ error: 'agent offline' }, 502); if (agent === 'hang') { held.push(res); return; } return out({ records: [record, worker], total: 2 }); }
 if (url.pathname === '/api/workspace/streams/c2/work') { asked.push(url.pathname); return out({ records: [], total: 0 }); }
 if (url.pathname === '/api/workspace/streams/c1/work-step') { asked.push(url.pathname + url.search); return out({ id: 'b', label: 'bash: npm test', state: 'completed', input: 'npm test', output: '12 passed', truncated: false }); }
 if (url.pathname.startsWith('/api/workspace/streams/')) return out({ id: url.pathname.split('/').pop(), title: 'chat', usage: null, messages: [{ id: 'm1', role: 'user', text: 'hello', at: 1000 }], activity: null, completed: 0, read: 0 });
 if (req.url.includes('events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ready\n\n'); }
 res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 1280, height: 820 } }); const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.goto(origin);
 // Isolated browser timing, on real rendered tool rows, without collecting labels.
 await page.route('**/probe-panel.js', route => route.fulfill({ path: 'dist/public/chat-renderer.js', contentType: 'text/javascript' }));
 const visibility = await page.evaluate(async worker => {
   const { createWorkPanel } = await import('/probe-panel.js');
   const marks = [];
   const probe = createWorkPanel({ supported: () => true, fetchWork: async () => ({ records:[worker] }),
     observePhase: mark => { marks.push(mark); throw Error('isolated sink closed'); } });
   document.body.append(probe.element);
   const start = performance.now();
   probe.open('probe');probe.showView('agents');
   await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
   probe.open(undefined);probe.element.remove();
   return { start, marks };
 }, worker);
 assert.deepEqual(visibility.marks.map(mark => mark.phase), ['tool-visible']);
 assert.ok(visibility.marks[0].ms >= visibility.start);
 assert.deepEqual(Object.keys(visibility.marks[0]).sort(), ['ms','phase']);
 const panel = page.locator('.work-panel');
 await page.getByRole('button', { name: 'Peter chat', exact: true }).first().click();
 await panel.waitFor({ state: 'visible', timeout: 8000 });
 assert.equal(await panel.getAttribute('data-stale'), 'false', 'fresh while the agent answers');
 assert.match(await panel.locator('.work-card-state').first().textContent(), /^running$/);
 assert.equal(await panel.locator('.work-dispatch-tools .work-task-label').textContent(), 'read');
 agent = 'down';
 // A blink is not silence: after ~12 s (three failed polls) the list is still fresh; six failed polls (every 4 s) mark it, BEFORE the 60 s limit applies.
 await page.waitForTimeout(12000); assert.equal(await panel.getAttribute('data-stale'), 'false', 'three failed polls do not make the agent "gone"');
 await page.waitForFunction(() => document.querySelector('.work-panel')?.dataset.stale === 'true', null, { timeout: 30000 });
 assert.match(await panel.locator('.work-panel-stale').textContent(), /No answer from the agent since \d\d:\d\d/);
 assert.match(await panel.locator('.work-card-state').first().textContent(), /^last seen: running$/, 'the run is no longer shown as current');
 assert.equal(await panel.locator('.work-panel-count').textContent(), 'no answer');
 assert.equal(await panel.evaluate(root => root.getAnimations({ subtree: true }).filter(a => a.animationName === 'work-spin').length), 0, 'stale work stops spinning');
 assert.equal(await panel.locator('.work-dispatch-tools').count(), 0);
 assert.match(await panel.locator('.work-dispatch').textContent(),/Tool status unknown/);
 agent = 'up';
 await page.waitForFunction(() => document.querySelector('.work-panel')?.dataset.stale === 'false', null, { timeout: 12000 });
 assert.equal(await panel.locator('.work-panel-stale').count(), 0); assert.match(await panel.locator('.work-card-state').first().textContent(), /^running$/);
 assert.equal(await panel.locator('.work-dispatch-tools .work-task-label').textContent(), 'read');
 // A poll that is never answered raises no error and draws nothing by itself: the list must still grow old on screen.
 agent = 'hang';
 await page.waitForFunction(() => document.querySelector('.work-panel')?.dataset.stale === 'true', null, { timeout: 100000 });
 assert.match(await panel.locator('.work-card-state').first().textContent(), /^last seen: running$/);
 assert.deepEqual(errors, []); console.log('Work freshness: silent agent marks the list out of date (last seen), answering again clears it.');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); await dashboard.close?.(); for (const res of held) res.destroy(); backend.closeAllConnections?.(); backend.close(); process.exit(process.exitCode ?? 0); }
