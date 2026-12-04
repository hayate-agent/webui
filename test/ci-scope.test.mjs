import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { selectScope } from '../scripts/ci-scope.mjs';

test('explicit groups select only their own paths, including previous head', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-groups-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(cwd, 'base'), 'base'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', base);
  const groups = {
    sidebar: ['test/sidebar.browser.mjs', 'test/sidebar-footer.browser.mjs', 'test/menu-stays.browser.mjs'],
    'session-sort': ['dashboard/public/session-sort.js', 'test/session-sort.test.mjs'],
    'pending-order': ['dashboard/public/pending-order.js', 'test/pending-order.test.mjs'],
    'chat-browser': ['test/draft-follows-chat.browser.mjs', 'test/pi-main-chat.browser.mjs', 'test/timeline-rail-full.browser.mjs'],
  };
  const commitPath = path => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), 'changed'); git('add', '.'); git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const scope = (head, before = base) => selectScope({ cwd, eventName: 'push', ref: 'refs/heads/feature', head, event: { ref: 'refs/heads/feature', before, after: head, deleted: false } });
  for (const [group, paths] of Object.entries(groups)) {
    for (const path of paths) {
      git('reset', '--hard', base);
      assert.equal(scope(commitPath(path)), group, path);
    }
    git('reset', '--hard', base);
    commitPath(paths[0]); assert.equal(scope(commitPath(paths[1])), group);
  }
  // Exercise the real workflow's allowlist with the selector's actual result.
  const workflowPath = new URL('../.forgejo/workflows/ci.yml', import.meta.url);
  let workflow;
  try { workflow = readFileSync(workflowPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (workflow) {
    assert.match(workflow, /if \[ "\$CI_SCOPE" = sidebar \]; then\s+node test\/menu-stays\.browser\.mjs\s+fi/);
  }
  const workflowScope = candidate => {
    if (!workflow) return candidate; // Public snapshots omit the private workflow.
    const statement = workflow.match(/case "\$scope_candidate" in [^\n]+\) scope=\$scope_candidate;; esac/);
    assert.ok(statement);
    return execFileSync('sh', ['-ec', `scope=full; scope_candidate="$1"; ${statement[0]}; printf %s "$scope"`, 'sh', candidate], { encoding: 'utf8' });
  };
  git('reset', '--hard', base);
  assert.equal(workflowScope(scope(commitPath('test/remote-project.browser.mjs'))), 'remote-project-browser');
  git('reset', '--hard', base);
  commitPath('test/remote-project.browser.mjs');
  assert.equal(workflowScope(scope(commitPath('dashboard/public/workspace-client.js'))), 'full');
  git('reset', '--hard', base);
  commitPath('test/remote-project.browser.mjs');
  assert.equal(scope(commitPath('test/sidebar.browser.mjs')), 'full');
  for (let mask = 1; mask < 8; mask++) {
    git('reset', '--hard', base);
    let head;
    for (const [i, path] of groups['chat-browser'].entries()) if (mask & (1 << i)) head = commitPath(path);
    assert.equal(scope(head), 'chat-browser', `chat-browser combination ${mask}`);
  }
  git('reset', '--hard', base);
  commitPath(groups['chat-browser'][0]); assert.equal(scope(commitPath('dashboard/public/workspace-client.js')), 'full');
  git('reset', '--hard', base);
  commitPath(groups['session-sort'][0]); const mixed = commitPath(groups['pending-order'][0]);
  assert.equal(scope(mixed), 'full');
  git('revert', '--no-edit', 'HEAD');
  assert.equal(scope(git('rev-parse', 'HEAD'), mixed), 'full');
  git('reset', '--hard', base);
  assert.equal(scope(commitPath('dashboard/public/unknown.js')), 'full');
  git('reset', '--hard', base);
  commitPath(groups.sidebar[0]); assert.equal(scope(commitPath('unmapped')), 'full');
});

test('workflow accepts chat-browser and runs its browser tests with the focused baseline', () => {
  let workflow;
  try { workflow = readFileSync(new URL('../.forgejo/workflows/ci.yml', import.meta.url), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const snapshot = JSON.parse(readFileSync(new URL('../PUBLIC-SNAPSHOT.json', import.meta.url), 'utf8'));
    assert.equal(snapshot.schema, 1);
    assert.match(snapshot.sourceSHA, /^[a-f0-9]{40}$/);
    assert.ok(Array.isArray(snapshot.files));
    assert.ok(snapshot.files.some(file => file.path === '.github/workflows/ci.yml'));
    assert.ok(!snapshot.files.some(file => file.path.startsWith('.forgejo/')));
    const publicWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    assert.match(publicWorkflow, /runs-on: ubuntu-latest/);
    assert.match(publicWorkflow, /npm test/);
    return; // Scope semantics above/below still run; private workflow bytes are authority-pinned by the publisher.
  }
  const selection = workflow.match(/case "\$scope_candidate" in ([^\n]+)\) scope=\$scope_candidate;; esac/);
  assert.ok(selection);
  assert.ok(selection[1].split('|').includes('chat-browser'));
  const focused = workflow.match(/if \[ "\$CI_SCOPE" != full \]; then\n([\s\S]*?)\n              exit 0/);
  assert.ok(focused);
  const calls = execFileSync('sh', ['-ec', `npm() { :; }; npx() { :; }; node() { echo "$*"; }; CI_SCOPE=chat-browser; ${focused[1]}`], { encoding: 'utf8' }).trim().split('\n');
  for (const file of ['sidebar', 'sidebar-footer', 'session-picker', 'send-order', 'draft-follows-chat', 'pi-main-chat', 'timeline-rail-full']) {
    assert.ok(calls.includes(`test/${file}.browser.mjs`), file);
  }
  assert.ok(calls.includes('--test test/ci-scope.test.mjs test/session-sort.test.mjs test/pending-order.test.mjs'));
  assert.ok(selection[1].split('|').includes('remote-project-browser'));
  const remoteCalls = execFileSync('sh', ['-ec', `npm() { :; }; npx() { :; }; node() { echo "$*"; }; CI_SCOPE=remote-project-browser; ${focused[1]}`], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(remoteCalls.includes('test/remote-project.browser.mjs'));
  assert.ok(!remoteCalls.includes('test/draft-follows-chat.browser.mjs'));
  for (const file of ['sidebar', 'sidebar-footer', 'session-picker', 'send-order']) {
    assert.ok(remoteCalls.includes(`test/${file}.browser.mjs`), file);
  }
  assert.ok(remoteCalls.includes('--test test/ci-scope.test.mjs test/session-sort.test.mjs test/pending-order.test.mjs'));
  assert.ok(remoteCalls.includes('--test test/ci-playwright-version.test.mjs'));
});

test('scope selection uses verified branch history and fails closed', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  mkdirSync(join(cwd, 'test')); writeFileSync(join(cwd, 'shared'), 'base');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(cwd, 'test/sidebar.browser.mjs'), 'sidebar');
  git('add', '.'); git('commit', '-qm', 'sidebar');
  const head = git('rev-parse', 'HEAD');
  const input = { cwd, eventName: 'push', ref: 'refs/heads/feature', head, event: { ref: 'refs/heads/feature', before: base, after: head, deleted: false } };
  assert.equal(selectScope(input), 'sidebar');
  const { deleted, ...forgejoEvent } = input.event;
  assert.equal(selectScope({ ...input, event: forgejoEvent }), 'sidebar');
  for (const change of [
    { ref: 'refs/heads/main', event: { ...input.event, ref: 'refs/heads/main' } },
    { eventName: 'pull_request' }, { event: undefined },
    { event: { ...input.event, before: '0'.repeat(40) } },
    { event: { ...input.event, before: 'f'.repeat(40) } },
    { event: { ...input.event, after: base } },
    { head: base }, { event: { ...input.event, deleted: true } },
    { event: { ...input.event, deleted: null } }, { event: { ...input.event, deleted: 'false' } },
    { event: { ...forgejoEvent, after: '0'.repeat(40) } },
  ]) assert.equal(selectScope({ ...input, ...change }), 'full');
  writeFileSync(join(cwd, 'shared'), 'changed'); git('add', '.'); git('commit', '-qm', 'shared');
  const sharedHead = git('rev-parse', 'HEAD');
  assert.equal(selectScope({ ...input, head: sharedHead, event: { ...input.event, before: head, after: sharedHead } }), 'full');
  git('revert', '--no-edit', 'HEAD');
  const reverted = git('rev-parse', 'HEAD');
  assert.equal(selectScope({ ...input, head: reverted, event: { ...input.event, before: sharedHead, after: reverted } }), 'full');
  assert.equal(selectScope({ ...input, event: { ...input.event, before: reverted } }), 'full'); // non-fast-forward
  git('reset', '--hard', head);
  assert.equal(selectScope(input), 'sidebar');
  writeFileSync(join(cwd, '.git/shallow'), `${base}\n`);
  assert.equal(selectScope(input), 'full');
  rmSync(join(cwd, '.git/shallow'));
  assert.equal(selectScope(input), 'sidebar');
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(selectScope(input), 'full');
});
