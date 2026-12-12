import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('CI dependency regression runs in an audited public snapshot without private Forgejo files', async () => {
 const root = await mkdtemp(join(tmpdir(), 'public-ci-'));
 try {
  await mkdir(join(root, 'test'));
  await mkdir(join(root, '.github/workflows'), { recursive: true });
  for (const name of ['ci-test-dependencies.test.mjs', 'hermes-onboarding.test.mjs']) {
   await copyFile(new URL(name, import.meta.url), join(root, 'test', name));
  }
  await copyFile(new URL('../.github/workflows/ci.yml', import.meta.url), join(root, '.github/workflows/ci.yml'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, ['--test', join(root, 'test/ci-test-dependencies.test.mjs')], { encoding: 'utf8', env });
  assert.notEqual(run().status, 0, 'missing private CI alone is not an allowed skip');
  await writeFile(join(root, 'PUBLIC-SNAPSHOT.json'), JSON.stringify({ schema: 1, sourceSHA: 'a'.repeat(40), files: [{ path: '.github/workflows/ci.yml' }] }));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /# SKIP/);
  await writeFile(join(root, 'PUBLIC-SNAPSHOT.json'), JSON.stringify({ schema: 1, sourceSHA: 'invalid', files: [] }));
  assert.notEqual(run().status, 0, 'malformed public marker cannot hide missing native authority');
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});
