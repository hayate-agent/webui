// Invoked only by the public GitHub tag workflow, before the git-less image build.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { webuiVersion } from './version.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 10000 }).trim();
const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const [tag, expected] = process.argv.slice(2);
if (!tag?.startsWith('v') || !sha(expected)) throw Error('Expected an exact public WebUI release tag and revision');
git('check-ref-format', `refs/tags/${tag}`);
const revision = git('rev-parse', 'HEAD');
if (revision !== git('rev-parse', `${expected}^{commit}`) || git('rev-parse', `refs/tags/${tag}^{commit}`) !== revision) throw Error('WebUI tag does not match the checked-out build');
const parent = git('show', '-s', '--format=%P', revision).split(' ')[0];
if (!sha(parent)) throw Error('Missing public WebUI comparison baseline');
const prior = git('describe', '--tags', '--first-parent', '--match=v[0-9]*.[0-9]*.[0-9]*', '--always', '--abbrev=0', parent);
const fromRevision = /^v\d+\.\d+\.\d+$/.test(prior) ? git('rev-parse', `refs/tags/${prior}^{commit}`) : parent;
const subjects = git('log', '--first-parent', '-9', '--format=%s', `${fromRevision}..${revision}`).split('\n');
const notes = [...new Set(subjects.slice(0, subjects.length > 8 ? 7 : 8).map(title => title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 220)).filter(Boolean))].reverse();
if (subjects.length > 8) notes.unshift('Earlier changes omitted from this bounded source comparison.');
const metadata = { schema: 1, component: 'webui', revision, fromRevision, notes };
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
if (!webuiVersion({ git, pkg, env: { HAYATE_WEBUI_REVISION: revision }, notes: metadata }).notes) throw Error('Invalid public WebUI release notes');
await writeFile('scripts/webui-release-notes.json', JSON.stringify(metadata) + '\n');
console.log(revision);
