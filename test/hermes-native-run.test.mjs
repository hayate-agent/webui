import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createProjection } from '../hermes-adapter/projection.mjs';
import { createRunEventProjection } from '../hermes-adapter/run-events.mjs';
import { createEventLog } from '../pi-adapter/event-log.mjs';
const fixture = JSON.parse(await readFile(new URL('./fixtures/hermes-kalliope-native-run.json', import.meta.url), 'utf8'));
const setup = () => {
 const projection = createProjection(createEventLog());
 const observer = createRunEventProjection({ projection, sessionId: fixture.session_id, runId: fixture.run_id, title: 'Native kalliope acceptance' });
 return { projection, observer };
};
test('actual kalliope native run projects main, native todo, five tool observations and two real children', () => {
 const { projection, observer } = setup();
 for (const event of fixture.events) observer.ingest(event);
 const board = projection.work(fixture.session_id), main = board.records[0];
 assert.equal(main.source, 'main'); assert.equal(main.state, 'open');
 assert.match(main.runtime, /observations only.*completed.*Plan still open/);
 assert.deepEqual(main.tasks.map(row => row.state), ['completed', 'running'], 'native turn completion must NOT close outstanding todo');
 const children = board.records.filter(row => row.source === 'subagent');
 assert.equal(children.length, 2); assert.ok(children.every(row => row.state === 'returned'));
 assert.ok(children.every(row => row.model === 'claude-opus-5-5'));
 const tools = [...projection.get(fixture.session_id).tools.values()];
 assert.equal(tools.length, 5);
 const terminal = tools.find(row => row.name === 'terminal');
 assert.match(projection.step(fixture.session_id, terminal.id).output, /HAYATE_NATIVE_TOOL_OK/);
 assert.equal(projection.step(fixture.session_id, terminal.id).truncated, true, 'native result is only a preview');
 assert.equal(projection.get(fixture.session_id).snapshot.execution_generation, undefined, 'legacy SSE must not invent canonical generations');
 assert.equal(projection.get(fixture.session_id).snapshot.running, false);
 assert.match(projection.get(fixture.session_id).finalOutput, /holding the acceptance marker/);
});
test('native observation rejects cross-run events and gaps; replay never duplicates cards', () => {
 const { projection, observer } = setup();
 assert.throws(() => observer.ingest({ ...fixture.events[0], run_id: 'run_' + '0'.repeat(32) }), /scoped/);
 observer.ingest(fixture.events[0]); assert.equal(observer.ingest(fixture.events[0]), false);
 assert.throws(() => observer.ingest(fixture.events[2]), /gap/);
 assert.match(projection.work(fixture.session_id).records[0].runtime, /disconnected/);
});
test('ambiguous legacy concurrent same-name completions do not guess call identity', () => {
 const { projection, observer } = setup();
 const ev = (seq, event) => ({ seq, event, run_id: fixture.run_id, tool: 'terminal', preview: 'observed' });
 observer.ingest(ev(0, 'tool.started')); observer.ingest(ev(1, 'tool.started')); observer.ingest(ev(2, 'tool.completed'));
 const tools = projection.get(fixture.session_id).tools;
 assert.equal(tools.get('native_0').status, 'running'); assert.equal(tools.get('native_1').status, 'running');
 assert.equal(tools.get('native_2_result').status, 'completed');
});
