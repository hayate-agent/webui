// Runs the browser suite in deterministic CI shards: the `test:browser` list in
// package.json stays the single source of truth; CI-only extras are prepended.
// Each file runs serially in its own process group with a hard deadline, so a
// hanging browser test is killed and named instead of blocking the job for 30 minutes.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CI_EXTRAS = ['node test/background-job-controls.browser.mjs', 'node test/inline-retry.browser.mjs', 'node test/voice.browser.mjs'];

export function browserCommands(pkg, extras = CI_EXTRAS) {
  const script = pkg?.scripts?.['test:browser'];
  if (typeof script !== 'string' || !script.trim()) throw Error('package.json has no test:browser script');
  const commands = [...extras, ...script.split('&&').map(command => command.trim())];
  for (const command of commands) {
    // Only plain `node test/<file>.mjs [arg]`: nothing the shell would interpret differently.
    if (!/^node test\/[\w.-]+\.mjs(?: [\w-]+)?$/.test(command)) throw Error(`Unsupported browser command: ${command}`);
  }
  if (new Set(commands).size !== commands.length) throw Error('Duplicate browser command');
  return commands.map(command => command.split(' ').slice(1));
}

export function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? '');
  if (!match || Number(match[1]) > Number(match[2])) throw Error(`Invalid shard: ${value}`);
  return [Number(match[1]), Number(match[2])];
}

// Round-robin keeps neighbouring (often similarly long) files in different shards.
export function shardOf(items, index, total) {
  return items.filter((_, position) => position % total === index - 1);
}

export function runOne(args, { timeoutMs, env = process.env, node = process.execPath } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(node, args, { stdio: 'inherit', env, detached: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // The whole group: Playwright's browser processes must not outlive the test.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, timedOut, ms: Date.now() - started }); });
    child.on('exit', code => {
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      resolve({ ok: code === 0 && !timedOut, timedOut, code, ms: Date.now() - started });
    });
  });
}

export async function main(argv, { pkg, env = process.env, log = console.log, run = runOne } = {}) {
  let shard = '1/1';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--shard' && argv[i + 1]) shard = argv[++i];
    else throw Error(`Unknown or incomplete option: ${argv[i]}`);
  }
  const [index, total] = parseShard(shard);
  const timeoutSeconds = Number(env.CI_BROWSER_TIMEOUT_SECONDS ?? 480);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw Error('Invalid CI_BROWSER_TIMEOUT_SECONDS');
  // CI_BROWSER_FILES (targeted push): only commands for these files; unset = the full list.
  const only = env.CI_BROWSER_FILES === undefined ? null : new Set(env.CI_BROWSER_FILES.split(/\s+/).filter(Boolean));
  const selected = shardOf(browserCommands(pkg).filter(args => !only || only.has(args[0])), index, total);
  log(`Browser shard ${index}/${total}: ${selected.length} file(s)${only ? ' (targeted)' : ''}, ${timeoutSeconds} s limit each`);
  for (const args of selected) {
    const name = args.join(' ');
    const result = await run(args, { timeoutMs: timeoutSeconds * 1000, env });
    log(`[browser ${(result.ms / 1000).toFixed(1)} s] ${name}${result.timedOut ? ' TIMED OUT' : result.ok ? '' : ` FAILED (${result.code})`}`);
    if (!result.ok) {
      log(result.timedOut ? `Browser test hung and was killed after ${timeoutSeconds} s: ${name}` : `Browser test failed: ${name}`);
      return 1;
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  main(process.argv.slice(2), { pkg }).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
