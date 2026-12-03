import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
    sidebar: ['test/sidebar.browser.mjs', 'test/sidebar-footer.browser.mjs'],
    'session-sort': ['dashboard/public/session-sort.js', 'test/session-sort.test.mjs'],
    'pending-order': ['dashboard/public/pending-order.js', 'test/pending-order.test.mjs'],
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
