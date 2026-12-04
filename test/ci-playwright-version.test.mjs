import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const script = new URL('../scripts/ci-playwright-version.mjs', import.meta.url);
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const run = input => spawnSync(process.execPath, [script.pathname], { input, encoding: 'utf8' });

test('extracts the actual lockfile version and follows upgrades', () => {
  const expected = lock.packages['node_modules/playwright'].version;
  assert.equal(run(JSON.stringify(lock)).stdout.trim(), expected);
  lock.packages['node_modules/playwright'].version = '2.3.4';
  lock.packages['node_modules/playwright-core'].version = '2.3.4';
  const result = run(JSON.stringify(lock));
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '2.3.4');
});

test('rejects missing, mismatched, malformed, and unsafe versions', () => {
  for (const [version, core] of [[undefined, '1.2.3'], ['1.2.3', '1.2.4'], ['1.2.3;echo bad', '1.2.3;echo bad'], ['^1.2.3', '^1.2.3']]) {
    const result = run(JSON.stringify({ packages: { 'node_modules/playwright': { version }, 'node_modules/playwright-core': { version: core } } }));
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
  assert.notEqual(run('{').status, 0);
});
