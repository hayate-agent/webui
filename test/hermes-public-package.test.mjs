import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';

// Runs unchanged in both the canonical repository and the audited public snapshot.
// A rendered Hermes invitation is not usable unless its checkout contains this kit.
test('Hermes self-setup checkout contains the documented executable connector kit', async () => {
 const root = new URL('../', import.meta.url);
 const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
 const expected = {
  'hermes:pair': 'node hermes-adapter/main.mjs pair',
  'hermes:start': 'node hermes-adapter/main.mjs start',
  'hermes:service': 'node scripts/hermes-service.mjs',
 };
 for (const [name, command] of Object.entries(expected)) {
  assert.equal(pkg.scripts[name], command, `${name} must invoke the native Hermes connector`);
  assert.ok((await stat(new URL(command.split(' ')[1], root))).isFile());
 }
 const guide = await readFile(new URL('docs/HERMES-ADAPTER.md', root), 'utf8');
 for (const name of Object.keys(expected)) assert.ok(guide.includes(name), `setup guide must document ${name}`);
 const entry = await readFile(new URL('hermes-adapter/main.mjs', root), 'utf8');
 assert.ok(entry.includes('--code-stdin'), 'agent setup must accept the invitation through stdin');
 const input = await readFile(new URL('scripts/pairing-input.mjs', root), 'utf8');
 assert.ok(input.includes('Ready for invitation input'), 'interactive agent setup needs the readiness signal');
});
