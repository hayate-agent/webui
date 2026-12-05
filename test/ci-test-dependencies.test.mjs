import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Forgejo Linux test image installs Python for the mandatory PTY pairing regression', async () => {
 const workflow = await readFile(new URL('../.forgejo/workflows/ci.yml', import.meta.url), 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
 });
 if (workflow === null) {
  // Public snapshots omit private workflows, but missing canonical authority still fails.
  const snapshot = JSON.parse(await readFile(new URL('../PUBLIC-SNAPSHOT.json', import.meta.url), 'utf8'));
  assert.equal(snapshot.schema, 1);
  assert.match(snapshot.sourceSHA, /^[a-f0-9]{40}$/);
  assert.ok(snapshot.files.some(file => file.path === '.github/workflows/ci.yml'));
  assert.ok(!snapshot.files.some(file => file.path.startsWith('.forgejo/')));
  const publicWorkflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(publicWorkflow, /runs-on: ubuntu-latest/, 'public tests run on the Python-equipped Ubuntu runner');
  assert.match(publicWorkflow, /npm test/, 'public CI must execute the mandatory PTY test');
 } else {
  const installs = workflow.match(/apt-get install[^']*/g) ?? [];
  assert.ok(installs.some(command => /\bpython3\b/.test(command)), 'node:bookworm-slim has no Python: install the PTY test dependency explicitly');
  assert.match(workflow, /npm ci --prefix \/tmp\/backend\/workspace --include=dev --ignore-scripts/, 'real workspace integration needs its declared image dependency');
  assert.match(workflow, /HAYATE_PLUGINS_ROOT=\/tmp\/backend npm run test:agent-parity-integration/, 'real local HTTP and remote WSS parity is mandatory in full CI');
 }
 const pairing = await readFile(new URL('./hermes-onboarding.test.mjs', import.meta.url), 'utf8');
 assert.match(pairing, /spawn\('python3'/);
 assert.doesNotMatch(pairing, /skip.*python|python.*skip/i, 'Linux PTY regression must not silently skip a missing dependency');
});
