// Causal CI test selection for pushes: run only the tests a change can affect.
// Fails closed: anything not provably traceable selects the full suite; the full suite
// also runs nightly (schedule) and on demand (workflow_dispatch).
//
// Edges (reader -> file it depends on):
//  - literal import/export-from, side-effect and dynamic import, require;
//  - literal repository paths in a file (`new URL('../x.js', import.meta.url)`, readFile('dashboard/...'),
//    esbuild entry points, spawned fixtures), so source -> fixture -> test is followed;
//  - every browser/integration test serves the built UI (dist/public, built from dashboard/), so a
//    change below dashboard/ selects all of them;
//  - tests with runtime-computed imports are selected by every code change.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserCommands } from './ci-browser.mjs';

const CODE_ROOTS = ['dashboard', 'server', 'pi-adapter', 'hermes-adapter', 'scripts', 'test'];
const SCAN_ROOTS = [...CODE_ROOTS, 'docs'];
// Build, dependency and CI inputs affect every test: the full suite runs.
const FULL_FILES = new Set(['package.json', 'package-lock.json', 'scripts/build.mjs', 'scripts/themes-css.mjs',
  'scripts/version.mjs', 'scripts/revision.txt', 'scripts/ci-select.mjs', 'scripts/ci-browser.mjs', 'scripts/ci-playwright-version.mjs']);
// Pure data: selected only through the tests that read them by name.
const DATA = /^(?:docs\/|\.plans\/|\.pi\/|\.github\/)|\.md$|^LICENSE$/;
const SOURCE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py)$/;
const unitTest = file => /^test\/[^/]+\.test\.mjs$/.test(file);
const integrationTest = file => /^test\/[^/]+\.integration\.mjs$/.test(file);
const browserTest = file => /^test\/[^/]+\.browser\.mjs$/.test(file) || file === 'test/browser.mjs';
const runnable = file => unitTest(file) || integrationTest(file) || browserTest(file);
// Reviewed tests whose computed `import(...)` loads code from outside this repository (the
// pinned Plugins backend, the PI runtime, a temporary copy); their repository dependencies are
// literal. Any other computed import is untraceable and selected by every code change.
export const EXTERNAL_DYNAMIC_IMPORTS = new Set([
  'test/agent-parity.integration.mjs', 'test/durable-chat.integration.mjs', 'test/registration.integration.mjs', 'test/standalone.integration.mjs', 'test/pairing.integration.mjs',
  'test/websocket.integration.mjs', 'test/enroll-prompt.browser.mjs', 'test/hermes-pairing.test.mjs',
  'test/pi-relay-native.test.mjs', 'test/pi-connector-reload.test.mjs', 'test/agent-read-contract.test.mjs',
  'test/message-time.test.mjs', 'test/work-items-machine-sync.test.mjs',
  'test/work-items-machine.integration.mjs',
  // Only the freshly installed temporary connector bundle is loaded by a computed path.
  'test/pi-connector.test.mjs',
  // Loads the adapter from a temporary release copy; it imports the same modules literally too.
  'test/pi-pruned-release.test.mjs',
  // Its fixtures contain a computed import as data for the selector under test.
  'test/ci-select.test.mjs',
]);

function walk(root, dir) {
  const full = path.join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full).flatMap(name => {
    if (name === 'node_modules' || name === 'dist') return [];
    const rel = `${dir}/${name}`;
    return statSync(path.join(root, rel)).isDirectory() ? walk(root, rel) : [rel];
  });
}

export function buildGraph(root) {
  const files = SCAN_ROOTS.flatMap(dir => walk(root, dir));
  const known = new Set(files);
  const sources = new Map(files.filter(file => SOURCE.test(file) || /\.(?:json|html)$/.test(file))
    .map(file => [file, readFileSync(path.join(root, file), 'utf8')]));
  const resolve = (from, spec) => {
    const candidates = [];
    if (spec.startsWith('.')) candidates.push(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
    else candidates.push(path.posix.normalize(spec));
    const base = candidates[0];
    const file = [base, `${base}.js`, `${base}.mjs`, `${base}.jsx`, `${base}/index.js`].find(c => known.has(c));
    if (file) return [file];
    // A literal directory (a plugin root, a fixture tree) depends on every file below it.
    // A top-level root ('./', 'test', 'dashboard') is too coarse to be a dependency.
    const below = base && base.includes('/') && !base.startsWith('..') ? files.filter(f => f.startsWith(`${base}/`)) : [];
    return below;
  };
  const reverse = new Map();
  const edge = (from, to) => { if (from === to) return; if (!reverse.has(to)) reverse.set(to, new Set()); reverse.get(to).add(from); };
  const literal = /["'`]((?:\.\.?\/)?[\w@.-]+(?:\/[\w@.[\]-]+)*)["'`]/g;
  const untraceable = [];
  for (const [file, source] of sources) {
    if (!SOURCE.test(file)) continue;
    for (const match of source.matchAll(literal)) {
      const spec = match[1];
      if (!spec.includes('/') && !spec.startsWith('.')) continue;
      for (const target of resolve(file, spec)) edge(file, target);
    }
    // A runtime-computed import of an object URL reads a literal path elsewhere in the file.
    if (/\bimport\s*\((?!\s*["'`])(?!\s*URL\.createObjectURL)/.test(source) && runnable(file) && !EXTERNAL_DYNAMIC_IMPORTS.has(file)) untraceable.push(file);
  }
  return { files, known, sources, reverse, untraceable };
}

/** Select the tests a set of changed repository paths can affect. */
export function selectTests(root, changed, graph = buildGraph(root)) {
  const { files, sources, reverse, untraceable } = graph;
  const tests = files.filter(runnable).sort();
  const full = reason => ({ mode: 'full', reason, tests });
  const paths = [...new Set(changed)].sort();
  if (!paths.length) return { mode: 'none', reason: 'No changed files', tests: [] };
  const importers = start => {
    const seen = new Set(start);
    for (const file of seen) for (const reader of reverse.get(file) ?? []) seen.add(reader);
    return seen;
  };
  const named = file => {
    const base = path.posix.basename(file);
    return [...sources].filter(([reader, source]) => reader.startsWith('test/') &&
      (source.includes(file) || source.includes(`'${base}'`) || source.includes(`"${base}"`) || source.includes(`/${base}'`) || source.includes(`/${base}"`)))
      .map(([reader]) => reader);
  };
  const distReaders = [...sources].filter(([reader, source]) => runnable(reader) && /\bdist\//.test(source)).map(([reader]) => reader);
  const selected = new Set();
  const reasons = [];
  for (const file of paths) {
    if (FULL_FILES.has(file) || file.startsWith('.forgejo/')) return full(`Build/CI input changed: ${file}`);
    if (!existsSync(path.join(root, file))) return full(`Deleted or renamed file: ${file}`);
    const data = DATA.test(file);
    const code = CODE_ROOTS.some(dir => file.startsWith(`${dir}/`));
    if (!data && !code) return full(`Untraceable path: ${file}`);
    const affected = new Set();
    for (const reader of importers([file, ...named(file)])) if (runnable(reader)) affected.add(reader);
    // Browser and integration tests serve the UI built from dashboard/ (dist/public), as do the
    // unit tests that read built assets.
    if (file.startsWith('dashboard/')) for (const test of [...tests, ...distReaders]) if (browserTest(test) || integrationTest(test) || distReaders.includes(test)) affected.add(test);
    if (code && !runnable(file) && !affected.size) return full(`No static test coverage: ${file}`);
    if (code && !file.startsWith('test/fixtures/')) for (const test of untraceable) affected.add(test);
    reasons.push(`${file}: ${affected.size}`);
    for (const test of affected) selected.add(test);
  }
  return { mode: 'targeted', reason: reasons.join(', '), tests: [...selected].sort() };
}

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);

/** Changed paths of this push relative to tested main, or null when they cannot be established. */
export function pushChanges({ cwd, eventName, ref, head, event }) {
  try {
    if (eventName !== 'push' || !ref?.startsWith('refs/heads/') || event?.ref !== ref || !sha(head) || event.after !== head ||
        (event.deleted !== undefined && event.deleted !== false)) return null;
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (git('rev-parse', 'HEAD').trim() !== head || git('rev-parse', '--is-shallow-repository').trim() !== 'false') return null;
    let base;
    if (ref === 'refs/heads/main') {
      // Main: exactly what this push added on top of the previous (tested) main head.
      if (!sha(event.before)) return null;
      git('merge-base', '--is-ancestor', event.before, head);
      base = event.before;
    } else {
      // Branch: the whole branch delta against main, so an earlier failed push is retested.
      const bases = git('merge-base', '--all', 'refs/remotes/origin/main', head).trim().split('\n');
      if (bases.length !== 1 || !sha(bases[0])) return null;
      base = bases[0];
    }
    return git('diff', '--name-only', '-z', '--no-renames', base, head, '--').split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/** The CI plan: `full`, or the selected unit, integration and browser tests. */
export function plan({ root = process.cwd(), env = process.env, event } = {}) {
  const scope = env.CHECK_SCOPE;
  if (scope === 'full') return { mode: 'full', reason: `${env.GITHUB_EVENT_NAME || 'manual'} run` };
  if (scope !== 'targeted') return { mode: 'full', reason: `Unknown CHECK_SCOPE: ${scope ?? ''}` };
  const changes = pushChanges({ cwd: root, eventName: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, head: env.GITHUB_SHA, event });
  if (!changes) return { mode: 'full', reason: 'Push changes not establishable' };
  const result = selectTests(root, changes);
  if (result.mode === 'full') return { mode: 'full', reason: result.reason };
  // Browser files run only through the reviewed CI list (package.json test:browser plus extras).
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const listed = new Set(browserCommands(pkg).map(args => args[0]));
  return { mode: 'targeted', reason: result.reason,
    unit: result.tests.filter(unitTest), integration: result.tests.filter(integrationTest),
    browser: result.tests.filter(file => browserTest(file) && listed.has(file)) };
}

/** Four shell-safe lines for the workflow: mode, then space-separated unit, integration and browser files. */
export function shellPlan(result) {
  const safe = file => /^test\/[\w.-]+\.mjs$/.test(file);
  const full = 'full\n\n\n';
  if (result.mode !== 'targeted') return full;
  const lists = [result.unit, result.integration, result.browser];
  if (!lists.every(list => Array.isArray(list) && list.every(safe))) return full;
  return [result.mode, ...lists.map(list => list.join(' '))].join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let result;
  try {
    let event;
    try { event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')); } catch { /* not establishable: full */ }
    result = plan({ event });
  } catch (error) {
    result = { mode: 'full', reason: `Selector error: ${error.message}` };
  }
  // stderr: human-readable reason in the job log; stdout: the plan the workflow consumes.
  console.error(`CI plan: ${result.mode} (${result.reason})`);
  if (result.mode === 'targeted') console.error(`  unit: ${result.unit.length}, integration: ${result.integration.length}, browser: ${result.browser.length}`);
  process.stdout.write(shellPlan(result));
}
