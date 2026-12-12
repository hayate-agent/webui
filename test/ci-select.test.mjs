import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { selectTests, pushChanges, plan, shellPlan, buildGraph } from '../scripts/ci-select.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'ci-select-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  return root;
}

const sources = {
  'package.json': JSON.stringify({ scripts: { 'test:browser': 'node test/ui.browser.mjs && node test/other.browser.mjs' } }),
  'server/server.mjs': "import './speech.mjs';\nconst assets = new URL('../dist/public/', import.meta.url);",
  'server/speech.mjs': 'export {};',
  'pi-adapter/event-log.mjs': 'export const log = 1;',
  'pi-adapter/service.mjs': "import { log } from './event-log.mjs';",
  'hermes-adapter/plugin/adapter.py': 'x = 1',
  'dashboard/public/app.js': "import './sort.js';",
  'dashboard/public/sort.js': 'export {};',
  'docs/GUIDE.md': '#',
  'test/service.test.mjs': "import '../pi-adapter/service.mjs';",
  'test/sort.test.mjs': "import '../dashboard/public/sort.js';",
  'test/plugin.test.mjs': "spawnSync('python3', [new URL('./plugin.py', import.meta.url).pathname]);",
  'test/plugin.py': "ROOT = Path(__file__).parents[1] / 'hermes-adapter/plugin'",
  'test/docs.test.mjs': "readFile(new URL('../docs/GUIDE.md', import.meta.url));",
  'test/assets.test.mjs': "readFile(new URL('../dist/public/app.js', import.meta.url));",
  'test/unrelated.test.mjs': 'export {};',
  'test/ui.browser.mjs': "import { createDashboard } from '../server/server.mjs';",
  'test/other.browser.mjs': "import { createDashboard } from '../server/server.mjs';",
  'test/unlisted.browser.mjs': "import { createDashboard } from '../server/server.mjs';",
  'test/api.integration.mjs': "import '../server/server.mjs';",
};

test('selects transitive importers, literal path readers and plugin-directory readers only', t => {
  const root = fixture(t, sources);
  assert.deepEqual(selectTests(root, ['pi-adapter/event-log.mjs']).tests, ['test/service.test.mjs']);
  assert.deepEqual(selectTests(root, ['docs/GUIDE.md']).tests, ['test/docs.test.mjs']);
  // test/plugin.py reads the plugin directory; the test spawning plugin.py is the real reader.
  assert.deepEqual(selectTests(root, ['hermes-adapter/plugin/adapter.py']).tests, ['test/plugin.test.mjs']);
  // A changed test selects itself.
  assert.deepEqual(selectTests(root, ['test/unrelated.test.mjs']).tests, ['test/unrelated.test.mjs']);
  // The server is served by every browser/integration test.
  assert.deepEqual(selectTests(root, ['server/speech.mjs']).tests,
    ['test/api.integration.mjs', 'test/other.browser.mjs', 'test/ui.browser.mjs', 'test/unlisted.browser.mjs']);
  assert.equal(selectTests(root, []).mode, 'none');
});

test('a dashboard change selects every browser and integration test and the built-asset readers', t => {
  const root = fixture(t, sources);
  const result = selectTests(root, ['dashboard/public/app.js']);
  assert.equal(result.mode, 'targeted');
  assert.deepEqual(result.tests, ['test/api.integration.mjs', 'test/assets.test.mjs', 'test/other.browser.mjs', 'test/ui.browser.mjs', 'test/unlisted.browser.mjs']);
  assert.ok(selectTests(root, ['dashboard/public/sort.js']).tests.includes('test/sort.test.mjs'));
});

test('untraceable changes and computed imports fail closed or widen the selection', t => {
  const root = fixture(t, { ...sources,
    'scripts/build.mjs': 'export {};', 'pi-adapter/orphan.mjs': 'export {};', 'Dockerfile': 'FROM x', '.forgejo/workflows/ci.yml': 'on: push',
    'test/computed.test.mjs': 'const name = "x"; await import(name);' });
  for (const file of ['package.json', 'package-lock.json', 'scripts/build.mjs', '.forgejo/workflows/ci.yml', 'Dockerfile', 'pi-adapter/orphan.mjs', 'pi-adapter/deleted.mjs']) {
    const result = selectTests(root, ['pi-adapter/event-log.mjs', file]);
    assert.equal(result.mode, 'full', file);
    assert.ok(result.reason.includes(file), file);
  }
  // A test with a computed import is selected by every code change, but not by docs.
  assert.ok(selectTests(root, ['pi-adapter/event-log.mjs']).tests.includes('test/computed.test.mjs'));
  assert.ok(!selectTests(root, ['docs/GUIDE.md']).tests.includes('test/computed.test.mjs'));
  assert.deepEqual(buildGraph(root).untraceable, ['test/computed.test.mjs']);
});

function repo(t) {
  const root = fixture(t, sources);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', base);
  const commit = (path, content = 'changed') => { writeFileSync(join(root, path), content); git('add', '.'); git('commit', '-qm', path); return git('rev-parse', 'HEAD'); };
  return { root, git, base, commit };
}

test('push changes: branch delta against main, main delta from the previous head, fail closed otherwise', t => {
  const { root, git, base, commit } = repo(t);
  git('checkout', '-q', '-b', 'feature');
  const first = commit('pi-adapter/event-log.mjs', 'export const log = 2;');
  const second = commit('docs/GUIDE.md', '# changed');
  const input = { cwd: root, eventName: 'push', ref: 'refs/heads/feature', head: second, event: { ref: 'refs/heads/feature', before: first, after: second } };
  // The branch delta keeps the earlier push's change: a failed first push is retested.
  assert.deepEqual(pushChanges(input).sort(), ['docs/GUIDE.md', 'pi-adapter/event-log.mjs']);
  const main = { ...input, ref: 'refs/heads/main', event: { ...input.event, ref: 'refs/heads/main' } };
  assert.deepEqual(pushChanges(main), ['docs/GUIDE.md']);
  for (const change of [
    { eventName: 'pull_request' }, { event: undefined }, { head: first }, { event: { ...input.event, after: first } },
    { event: { ...input.event, deleted: true } }, { ref: 'refs/tags/v1', event: { ...input.event, ref: 'refs/tags/v1' } },
  ]) assert.equal(pushChanges({ ...input, ...change }), null, JSON.stringify(change));
  // Main without a valid previous head, or a non-fast-forward main push.
  assert.equal(pushChanges({ ...main, event: { ...main.event, before: '0'.repeat(40) } }), null);
  git('checkout', '-q', '--detach', base); const unrelated = commit('server/speech.mjs', 'export const x = 1;'); git('checkout', '-q', second);
  assert.equal(pushChanges({ ...main, event: { ...main.event, before: unrelated } }), null);
  writeFileSync(join(root, '.git/shallow'), `${base}\n`);
  assert.equal(pushChanges(input), null);
  rmSync(join(root, '.git/shallow'));
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(pushChanges(input), null);
});

test('plan: push is targeted, schedule/dispatch and unknown scopes are full; browser files come from the CI list', t => {
  const { root, git, commit } = repo(t);
  git('checkout', '-q', '-b', 'feature');
  const before = git('rev-parse', 'HEAD');
  const head = commit('server/speech.mjs', 'export const changed = 1;');
  const env = { CHECK_SCOPE: 'targeted', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature', GITHUB_SHA: head };
  const event = { ref: 'refs/heads/feature', before, after: head };
  const targeted = plan({ root, env, event });
  assert.equal(targeted.mode, 'targeted');
  assert.deepEqual(targeted.unit, []);
  assert.deepEqual(targeted.integration, ['test/api.integration.mjs']);
  // test/unlisted.browser.mjs is not in the reviewed CI browser list.
  assert.deepEqual(targeted.browser, ['test/other.browser.mjs', 'test/ui.browser.mjs']);
  assert.equal(shellPlan(targeted), 'targeted\n\ntest/api.integration.mjs\ntest/other.browser.mjs test/ui.browser.mjs\n');
  for (const scope of ['full', undefined, 'bogus']) assert.equal(plan({ root, env: { ...env, CHECK_SCOPE: scope }, event }).mode, 'full', String(scope));
  assert.equal(plan({ root, env, event: undefined }).mode, 'full');
  assert.equal(shellPlan({ mode: 'full' }), 'full\n\n\n');
  // Anything that is not a plain test path is never handed to the shell.
  assert.equal(shellPlan({ mode: 'targeted', unit: ['test/a.test.mjs; rm -rf /'], integration: [], browser: [] }), 'full\n\n\n');
  assert.equal(shellPlan({ mode: 'weird' }), 'full\n\n\n');
});

test('the real repository: typical changes stay targeted and small', () => {
  const root = new URL('..', import.meta.url).pathname;
  const graph = buildGraph(root);
  const pick = file => selectTests(root, [file], graph);
  assert.deepEqual(graph.untraceable, [], 'every computed import is reviewed in EXTERNAL_DYNAMIC_IMPORTS');
  const eventLog = pick('pi-adapter/event-log.mjs');
  assert.equal(eventLog.mode, 'targeted');
  assert.ok(eventLog.tests.length < 80, `${eventLog.tests.length}`);
  const sessionSort = pick('test/session-sort.test.mjs');
  assert.ok(sessionSort.tests.length <= 5, sessionSort.tests.join(' '));
  assert.equal(pick('package.json').mode, 'full');
});

test('workflow: push targeted, nightly and dispatch full, empty suites skip, required check kept', t => {
  let workflow;
  try { workflow = readFileSync(new URL('../.forgejo/workflows/ci.yml', import.meta.url), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('public snapshot omits the private workflow');
    return;
  }
  assert.match(workflow, /^on:\n(?:.*\n)*?  push:\n(?:.*\n)*?  schedule:\n    - cron: '[^']+'\n(?:.*\n)*?  workflow_dispatch:/m);
  assert.ok(workflow.includes("CHECK_SCOPE: ${{ github.event_name == 'push' && 'targeted' || 'full' }}"));
  assert.ok(workflow.includes('node scripts/ci-select.mjs'));
  // Selector failure or unexpected output falls back to the full suite.
  assert.ok(workflow.includes("|| plan=$(printf 'full\\n\\n\\n')"));
  assert.ok(workflow.includes('case "$mode" in targeted) ;; *) mode=full; unit_files=; integration_files=; browser_files= ;; esac'));
  assert.ok(workflow.includes("browser-*) if [ -z \"$browser_files\" ]; then echo 'No browser test affected.'; exit 0; fi ;;"));
  assert.ok(workflow.includes('if [ "$CI_MODE" = full ]; then unset CI_BROWSER_FILES; fi'));
  assert.match(workflow, /if \[ "\$CI_MODE" = full \]; then\n\s+npm test\n/);
  assert.match(workflow, /^  check:\n    needs: \[suites\]\n    if: \$\{\{ always\(\) \}\}$/m);
  // Evaluate the plan parsing exactly as the workflow does.
  const parse = workflow.match(/          mode=\$\(printf[\s\S]*?esac\n/);
  assert.ok(parse);
  const run = plan => execFileSync('sh', ['-ec', `plan="$1"\n${parse[0]}printf '%s|%s|%s|%s' "$mode" "$unit_files" "$integration_files" "$browser_files"`, 'sh', plan], { encoding: 'utf8' });
  assert.equal(run('targeted\ntest/a.test.mjs\n\ntest/b.browser.mjs'), 'targeted|test/a.test.mjs||test/b.browser.mjs');
  assert.equal(run('garbage\ntest/a.test.mjs\n\n'), 'full|||');
  assert.equal(run(''), 'full|||');
});
