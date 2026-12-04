// Read the lockfile from stdin so CI can stream it to a remote Docker daemon.
let input = '';
for await (const chunk of process.stdin) input += chunk;
const lock = JSON.parse(input);
const version = lock.packages?.['node_modules/playwright']?.version;
const coreVersion = lock.packages?.['node_modules/playwright-core']?.version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || coreVersion !== version) {
  throw new Error('Expected matching, exact locked Playwright and playwright-core versions');
}
console.log(version);
