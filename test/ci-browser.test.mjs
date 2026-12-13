import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { browserCommands, parseShard, shardOf, main, runOne, CI_EXTRAS } from '../scripts/ci-browser.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('browser shards cover every package.json browser test and the CI extras exactly once', () => {
  const all = browserCommands(pkg).map(args => args.join(' '));
  const listed = pkg.scripts['test:browser'].split('&&').map(command => command.trim().replace(/^node /, ''));
  for (const command of [...listed, ...CI_EXTRAS.map(command => command.replace(/^node /, ''))]) assert.ok(all.includes(command), command);
  for (const total of [1, 2, 3, 4]) {
    const parts = Array.from({ length: total }, (_, i) => shardOf(all, i + 1, total));
    assert.deepEqual(parts.flat().sort(), [...all].sort(), `${total} shards`);
    assert.ok(Math.max(...parts.map(p => p.length)) - Math.min(...parts.map(p => p.length)) <= 1);
  }
  for (const args of browserCommands(pkg)) assert.ok(existsSync(new URL(`../${args[0]}`, import.meta.url)), args[0]);
});

test('unsupported commands, duplicates and bad shards fail closed', () => {
  assert.throws(() => browserCommands({ scripts: {} }), /no test:browser/);
  assert.throws(() => browserCommands({ scripts: { 'test:browser': 'node test/a.browser.mjs; rm -rf /' } }, []), /Unsupported/);
  assert.throws(() => browserCommands({ scripts: { 'test:browser': 'node test/a.browser.mjs && node test/a.browser.mjs' } }, []), /Duplicate/);
  for (const bad of ['0/3', '4/3', '1', 'a/b', '']) assert.throws(() => parseShard(bad), /Invalid shard/);
  assert.deepEqual(parseShard('2/3'), [2, 3]);
});

test('a failing file stops its shard and is named with its exit code', async () => {
  const lines = [];
  const ran = [];
  const listed = { scripts: { 'test:browser': 'node test/a.browser.mjs && node test/b.browser.mjs --x && node test/c.browser.mjs' } };
  const run = async args => { ran.push(args.join(' ')); return args[0] === 'test/b.browser.mjs' ? { ok: false, timedOut: false, code: 2, ms: 5 } : { ok: true, ms: 1 }; };
  assert.equal(await main(['--shard', '1/1'], { pkg: listed, log: line => lines.push(line), run, env: {} }), 1);
  assert.deepEqual(ran.slice(-2), ['test/a.browser.mjs', 'test/b.browser.mjs --x']);
  assert.ok(lines.includes('Browser test failed: test/b.browser.mjs --x'));
  assert.ok(lines.some(line => line.endsWith('test/b.browser.mjs --x FAILED (2)')));
});

test('main reports a hung file by name and returns failure', async () => {
  const lines = [];
  const pkgWithExtras = { scripts: { 'test:browser': 'node test/one.browser.mjs && node test/two.browser.mjs' } };
  const run = async args => (args[0] === 'test/inline-retry.browser.mjs' ? { ok: false, timedOut: true, ms: 9 } : { ok: true, ms: 1 });
  assert.equal(await main(['--shard', '1/1'], { pkg: pkgWithExtras, log: line => lines.push(line), run, env: { CI_BROWSER_TIMEOUT_SECONDS: '3' } }), 1);
  assert.ok(lines.some(line => line === 'Browser test hung and was killed after 3 s: test/inline-retry.browser.mjs'));
  assert.ok(!lines.some(line => line.includes('test/one.browser.mjs')), 'later files do not run after a failure');
  await assert.rejects(main(['--shard', '1/1'], { pkg: pkgWithExtras, run, env: { CI_BROWSER_TIMEOUT_SECONDS: '0' } }), /CI_BROWSER_TIMEOUT_SECONDS/);
  await assert.rejects(main(['--bogus'], { pkg: pkgWithExtras, run }), /Unknown/);
});

test('CI_BROWSER_FILES limits a shard to the targeted files; empty selects none, unset selects all', async () => {
  const listed = { scripts: { 'test:browser': 'node test/a.browser.mjs && node test/b.browser.mjs --x && node test/b.browser.mjs && node test/c.browser.mjs' } };
  const ranWith = async env => { const ran = []; await main(['--shard', '1/1'], { pkg: listed, log: () => {}, env, run: async args => { ran.push(args.join(' ')); return { ok: true, ms: 1 }; } }); return ran; };
  assert.deepEqual(await ranWith({ CI_BROWSER_FILES: 'test/b.browser.mjs' }), ['test/b.browser.mjs --x', 'test/b.browser.mjs']);
  assert.deepEqual(await ranWith({ CI_BROWSER_FILES: '' }), []);
  assert.equal((await ranWith({})).length, 4 + CI_EXTRAS.length);
});

test('runOne kills a hanging process group at its deadline', async () => {
  const hang = await runOne(['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 300 });
  assert.equal(hang.ok, false);
  assert.equal(hang.timedOut, true);
  assert.ok(hang.ms < 5000);
  const ok = await runOne(['-e', 'process.exit(0)'], { timeoutMs: 5000 });
  assert.deepEqual([ok.ok, ok.timedOut], [true, false]);
  const failed = await runOne(['-e', 'process.exit(3)'], { timeoutMs: 5000 });
  assert.deepEqual([failed.ok, failed.code], [false, 3]);
});

test('workflow runs the unit suite and three browser shards in parallel behind one required check', t => {
  let workflow;
  try { workflow = readFileSync(new URL('../.forgejo/workflows/ci.yml', import.meta.url), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('public snapshot omits the private workflow');
    return;
  }
  assert.match(workflow, /fail-fast: false\s+matrix:\s+suite: \[unit, browser-1\/3, browser-2\/3, browser-3\/3\]/);
  assert.match(workflow, /exec node scripts\/ci-browser\.mjs --shard "\$\{CI_SUITE#browser-\}"/);
  assert.match(workflow, /\*\) echo "Unknown CI suite: \$CI_SUITE" >&2; exit 1 ;;/);
  // The required context `dashboard-ci / check (push)` remains a job named check that needs every suite.
  assert.match(workflow, /^  check:\n    needs: \[suites\]\n    if: \$\{\{ always\(\) \}\}$/m);
  assert.ok(workflow.includes('run: test "$SUITES_RESULT" = success'));
  assert.doesNotMatch(workflow, /npm run test:browser/);
});
