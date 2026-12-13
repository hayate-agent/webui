import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDashboard } from '../server/server.mjs';
import { DUE_ROUTE, dueError, duePatch, fromList, toList } from '../dashboard/public/work-items-due-model.js';

test('author lists accept lines and commas, trim, drop empties and duplicates', () => {
  assert.deepEqual(toList(' jira:a ,\n\ntodoist:b\r\njira:a '), ['jira:a', 'todoist:b']);
  assert.deepEqual(toList(undefined), []);
  assert.equal(fromList(['a', 'b']), 'a\nb');
  assert.equal(fromList(undefined), '');
});

test('the form becomes a patch the plugin validates: groups whole, no self, empty optional fields left out', () => {
  const patch = duePatch({
    enabled: true, mode: 'visible', time: ' 08:30 ', timezone: ' ', principal: '', pollSeconds: '120', defaultGroup: 'notify',
    allow: 'c:op', deny: 'c:bad\nc:worse',
    groups: [{ id: ' ops ', label: 'Ops', permission: 'full', authors: 'c:x, c:y' }, { id: 'ro', label: '', permission: 'ignore', authors: '' }],
  });
  assert.deepEqual(patch, {
    enabled: true, mode: 'visible', time: '08:30', pollSeconds: 120, defaultGroup: 'notify', allow: ['c:op'], deny: ['c:bad', 'c:worse'],
    groups: [{ id: 'ops', label: 'Ops', permission: 'full', authors: ['c:x', 'c:y'] }, { id: 'ro', permission: 'ignore', authors: [] }],
  });
  assert.ok(!('self' in patch) && !('timezone' in patch) && !('principal' in patch));
  assert.equal(duePatch({ enabled: false }).enabled, false);
  assert.equal(duePatch({ enabled: 'yes' }).enabled, false, 'only a real checkbox state enables dispatch');
  assert.deepEqual(duePatch({ timezone: 'Europe/Berlin', principal: 'p' }).timezone, 'Europe/Berlin');
});

test('backend statuses become readable messages', () => {
  const missing = dueError(Object.assign(Error('Install backend plugin work-items to use this feature'), { status: 409 }));
  const old = dueError(Object.assign(Error('Update the work-items plugin to configure due tasks'), { status: 409 }));
  assert.match(missing, /keinen Work-Items-Dienst/);
  assert.doesNotMatch(missing, /zu alt/);
  assert.match(old, /zu alt/);
  assert.doesNotMatch(old, /keinen Work-Items-Dienst/);
  assert.match(dueError(Object.assign(Error('something else'), { status: 409 })), /something else/);
  assert.match(dueError({ status: 409 }), /409/);
  assert.match(dueError({ status: 401 }), /Operator/);
  assert.equal(dueError(Error('due.time must be HH:MM')), 'due.time must be HH:MM');
  assert.ok(dueError({}).length > 0);
});

test('the gateway forwards GET and PUT for the due settings route only; other PUTs stay refused', async () => {
  const seen = [];
  const backend = createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => { seen.push([req.method, req.url, Buffer.concat(chunks).toString()]); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ settings: { enabled: false } })); });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
  try {
    const write = (path, extra = {}) => fetch(origin + path, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Hayate-WebUI': '1', ...extra }, body: JSON.stringify({ enabled: true }) });
    assert.equal((await fetch(origin + DUE_ROUTE)).status, 200);
    assert.equal((await write(DUE_ROUTE)).status, 200);
    assert.deepEqual(seen.at(-1), ['PUT', DUE_ROUTE, '{"enabled":true}']);
    const before = seen.length;
    assert.equal((await write('/api/workspace/settings')).status, 405);
    assert.equal((await write(DUE_ROUTE, { Origin: 'https://foreign.example' })).status, 403, 'foreign origins cannot write');
    assert.equal((await write(DUE_ROUTE, { 'X-Hayate-WebUI': '0' })).status, 403, 'the WebUI marker header is still required');
    assert.equal(seen.length, before, 'refused writes never reach the backend');
  } finally { await dashboard.stop(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
