// Fail closed: exact paths in one group only; shared consumers remain unmapped.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const groups = {
  sidebar: new Set(['test/sidebar.browser.mjs', 'test/sidebar-footer.browser.mjs', 'test/menu-stays.browser.mjs']),
  'session-sort': new Set(['dashboard/public/session-sort.js', 'test/session-sort.test.mjs']),
  'pending-order': new Set(['dashboard/public/pending-order.js', 'test/pending-order.test.mjs']),
  'chat-browser': new Set(['test/draft-follows-chat.browser.mjs', 'test/pi-main-chat.browser.mjs', 'test/timeline-rail-full.browser.mjs']),
  'remote-project-browser': new Set(['test/remote-project.browser.mjs']),
};
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);

export function selectScope({ event, eventName, ref, head, cwd = process.cwd() }) {
  try {
    if (eventName !== 'push' || !ref?.startsWith('refs/heads/') || ref === 'refs/heads/main' ||
        event?.ref !== ref || (event.deleted !== undefined && event.deleted !== false) || !sha(head) || event.after !== head || !sha(event.before)) return 'full';
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (git('rev-parse', 'HEAD').trim() !== head || git('rev-parse', '--is-shallow-repository').trim() !== 'false') return 'full';
    git('merge-base', '--is-ancestor', event.before, head);
    const bases = git('merge-base', '--all', 'refs/remotes/origin/main', head).trim().split('\n');
    if (bases.length !== 1 || !sha(bases[0])) return 'full';
    git('merge-base', '--is-ancestor', bases[0], event.before);
    // Include both the current branch delta and paths reverted by this push.
    const changes = [head, event.before].flatMap(rev => git('diff', '--name-only', '-z', '--no-renames', bases[0], rev, '--').split('\0').filter(Boolean));
    if (!changes.length) return 'full';
    return Object.entries(groups).find(([, paths]) => changes.every(path => paths.has(path)))?.[0] ?? 'full';
  } catch {
    return 'full';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let event;
  try { event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')); } catch { /* full */ }
  console.log(selectScope({ event, eventName: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF, head: process.env.GITHUB_SHA }));
}
