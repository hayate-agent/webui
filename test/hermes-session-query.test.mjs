import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('Hermes standalone Session Query: operator boundaries, SQL/FTS, delegation and malformed provenance',()=>{
 const result=spawnSync('python3',[fileURLToPath(new URL('./hermes-session-query.py',import.meta.url))],{encoding:'utf8',timeout:30000});
 assert.equal(result.status,0,result.stderr||result.stdout);
});
