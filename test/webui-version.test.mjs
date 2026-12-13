import test from 'node:test';
import assert from 'node:assert/strict';
import { webuiVersion } from '../scripts/version.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rev = 'a'.repeat(39) + 'b';
const git = (answers = {}) => (...args) => { const key = args.join(' '); if (!(key in answers)) throw Error('no git'); return answers[key]; };

test('canonical version names source, not the available Git history depth', () => {
  const at = commits => webuiVersion({ pkg: { version: '0.2.1' }, git: git({ 'rev-parse HEAD': rev, 'rev-parse --is-shallow-repository': 'false', 'rev-list --count HEAD': String(commits) }) });
  assert.equal(at(113).version, '0.2.1+aaaaaaa');
  assert.equal(at(114).version, '0.2.1+aaaaaaa');
  assert.equal(at(113).commits, 113);
  assert.equal(at(114).commits, 114);
  assert.equal(at(114).version, webuiVersion({ pkg: { version: '0.2.1' }, git: git(), archived: rev }).version);
  assert.equal(at(114).revision, rev);
});
test('image builds without .git take revision and commit count from build arguments', () => {
  const result = webuiVersion({ pkg: { version: '0.2.1' }, git: git(), env: { HAYATE_WEBUI_REVISION: rev, HAYATE_WEBUI_COMMITS: '120' } });
  assert.equal(result.version, '0.2.1+aaaaaaa');
  assert.equal(result.commits, 120);
});
test('a git archive carries its revision via export-subst, an unexpanded placeholder is ignored', () => {
  assert.equal(webuiVersion({ pkg: { version: '0.2.1' }, git: git(), archived: rev + '\n' }).version, '0.2.1+aaaaaaa');
  assert.equal(webuiVersion({ pkg: { version: '0.2.1' }, git: git(), archived: '$Format:%H$\n' }).version, '0.2.1+unknown');
});
test('release notes only describe the exact build revision and are bounded', () => {
  const input = { pkg: { version: '0.2.1' }, git: git(), archived: rev };
  const notes = { schema: 1, component: 'webui', revision: rev, fromRevision: 'c'.repeat(40), notes: ['Fixed the update notice'] };
  assert.deepEqual(webuiVersion({ ...input, notes }).notes, notes.notes);
  assert.equal(webuiVersion({ ...input, notes }).fromRevision, notes.fromRevision);
  assert.equal(webuiVersion({ ...input, notes: { ...notes, revision: 'b'.repeat(40) } }).notes, undefined);
  assert.equal(webuiVersion({ ...input, notes: { ...notes, notes: ['x'.repeat(221)] } }).notes, undefined);
});
test('the public tag publisher packages the exact target and the skipped changes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'public-webui-notes-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const run = (binary, ...args) => execFileSync(binary, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const localGit = (...args) => run('git', ...args);
  localGit('init', '-q'); localGit('config', 'user.email', 'test@example.invalid'); localGit('config', 'user.name', 'Test');
  const commit = title => { localGit('commit', '-qm', title, '--allow-empty'); return localGit('rev-parse', 'HEAD'); };
  const first = commit('Previously published baseline'); localGit('tag', 'v0.1.0');
  commit('Resume pending work');
  const revision = commit('Explain installed updates'); localGit('tag', 'v0.2.0');
  await mkdir(join(cwd, 'scripts'));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ version: '0.2.0' }));
  const command = fileURLToPath(new URL('../scripts/package-release-notes.mjs', import.meta.url));
  assert.throws(() => run(process.execPath, command, 'v0.2.0', first));
  run(process.execPath, command, 'v0.2.0', revision);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'scripts/webui-release-notes.json'), 'utf8')), {
    schema: 1, component: 'webui', revision, fromRevision: first, notes: ['Resume pending work', 'Explain installed updates'],
  });
  localGit('tag', '-d', 'v0.1.0');
  run(process.execPath, command, 'v0.2.0', revision);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'scripts/webui-release-notes.json'), 'utf8')).notes, ['Explain installed updates']);
});
test('a native variant binds both notes and frontend identity without revealing its recipe', () => {
  const variant = 'a'.repeat(64), input = { pkg: { version: '0.2.1' }, git: git(), archived: rev, env: { HAYATE_WEBUI_VARIANT: variant } };
  const notes = { schema: 1, component: 'webui', revision: rev, notes: ['Reviewed change'] };
  assert.equal(webuiVersion({ ...input, notes }).notes, undefined);
  assert.deepEqual(webuiVersion({ ...input, notes: { ...notes, variant } }), { version: '0.2.1+aaaaaaa.aaaaaaaaaaaa', revision: rev, variant, commits: null, notes: notes.notes });
});
test('a shallow checkout never reports a wrong commit count', () => {
  const result = webuiVersion({ pkg: { version: '0.2.1' }, git: git({ 'rev-parse HEAD': rev, 'rev-parse --is-shallow-repository': 'true', 'rev-list --count HEAD': '1' }) });
  assert.equal(result.version, '0.2.1+aaaaaaa'); assert.equal(result.commits, null);
});
test('missing metadata is labelled unknown, never a fixed number; hostile inputs are ignored', () => {
  assert.equal(webuiVersion({ pkg: { version: '0.2.1' }, git: git() }).version, '0.2.1+unknown');
  assert.equal(webuiVersion({ pkg: { version: 'evil<script>' }, git: git() }).version, '0.0.0+unknown');
  const result = webuiVersion({ pkg: { version: '0.2.1' }, git: git(), env: { HAYATE_WEBUI_REVISION: 'not-a-revision', HAYATE_WEBUI_COMMITS: '-5' } });
  assert.equal(result.version, '0.2.1+unknown');
});
