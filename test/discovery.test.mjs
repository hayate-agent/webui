import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverAgent, mergeSnapshot, keepKnown, failedSnapshot } from '../dashboard/public/agent-discovery.js';

for (const streamsFail of [false, true]) for (const projectsFail of [false, true]) {
  test(`discovery retains successful responses: streamsFail=${streamsFail}, projectsFail=${projectsFail}`, async () => {
    const streams = [{ id: 'legacy-chat', projectId: null }];
    const projects = [{ id: 'project' }];
    const calls = [];
    const snapshot = await discoverAgent(async (capability, input) => {
      calls.push([capability, input]);
      if (capability === 'streams') {
        if (streamsFail) throw Error('unavailable');
        return { streams, features: ['standalone-chats'] };
      }
      if (projectsFail) throw Error('unavailable');
      return { projects };
    });
    assert.deepEqual(snapshot.streams, streamsFail ? [] : streams);
    assert.deepEqual(snapshot.projects, projectsFail ? [] : projects);
    assert.equal(snapshot.unavailable, streamsFail && projectsFail);
    assert.equal(snapshot.incomplete, streamsFail !== projectsFail);
    assert.deepEqual(snapshot.features, streamsFail ? undefined : ['standalone-chats']);
    assert.deepEqual(calls, [['streams', { action: 'list' }], ['projects', { action: 'list' }]]);
    assert.equal(streams.length, 1);
  });
}

test('a PI stream list without projects never leaves the sidebar lists undefined', () => {
  const known = { projects: [{ id: 'p' }], streams: [{ id: 'old' }], features: ['pi-host-v1', 'pi-live-v1'] };
  const merged = mergeSnapshot(known, { streams: [{ id: 'new' }], features: ['pi-host-v1', 'pi-live-v1'] });
  assert.deepEqual(merged.projects, [{ id: 'p' }]);
  assert.deepEqual(merged.streams, [{ id: 'new' }]);
  const cold = mergeSnapshot(undefined, { streams: [{ id: 'new' }] });
  assert.deepEqual(cold.projects, []);
  assert.deepEqual(mergeSnapshot(undefined, {}).streams, []);
  assert.deepEqual(mergeSnapshot({ projects: [{ id: 'p' }] }, { projects: [] }).projects, []);
  assert.deepEqual(mergeSnapshot({ streams: [{ id: 'old' }] }, { features: [] }).streams, [{ id: 'old' }]);
});

test('features announced earlier survive an answer that is missing or empty; a real answer wins', () => {
  const known = { features: ['work-list-v1', 'session-model-v1'], streams: [{ id: 'a' }], projects: [{ id: 'p' }] };
  assert.deepEqual(keepKnown(known, { streams: [], projects: [], unavailable: false }).features, known.features, 'no features in the answer');
  assert.deepEqual(keepKnown(known, { streams: [], features: [] }).features, known.features, 'an empty list of features from a loaded agent');
  assert.deepEqual(keepKnown(known, { features: ['work-list-v1'] }).features, ['work-list-v1'], 'a non-empty answer replaces');
  assert.equal(keepKnown(undefined, { streams: [] }).features, undefined, 'nothing known, nothing invented');
  assert.deepEqual(keepKnown(undefined, { features: [] }).features, [], 'first answer is taken as it is');
});

test('an agent that did not answer keeps its known lists and features and is marked unavailable', () => {
  const known = { features: ['work-list-v1'], streams: [{ id: 'a' }], projects: [{ id: 'p' }] };
  assert.deepEqual(failedSnapshot(known), { projects: [{ id: 'p' }], streams: [{ id: 'a' }], features: ['work-list-v1'], unavailable: true });
  assert.deepEqual(failedSnapshot(undefined), { projects: [], streams: [], unavailable: true });
});

test('a list that failed keeps the chats and projects known so far; a list that answered replaces them', () => {
  const known = { streams: [{ id: 'a' }], projects: [{ id: 'p' }], features: ['work-list-v1'] };
  const failedStreams = keepKnown(known, { streams: [], projects: [{ id: 'q' }], streamsFailed: true, projectsFailed: false });
  assert.deepEqual(failedStreams.streams, [{ id: 'a' }]); assert.deepEqual(failedStreams.projects, [{ id: 'q' }]);
  const failedProjects = keepKnown(known, { streams: [{ id: 'b' }], projects: [], streamsFailed: false, projectsFailed: true, features: ['work-list-v1'] });
  assert.deepEqual(failedProjects.projects, [{ id: 'p' }]); assert.deepEqual(failedProjects.streams, [{ id: 'b' }]);
  assert.deepEqual(keepKnown(known, { streams: [], projects: [], streamsFailed: false, projectsFailed: false }).streams, [], 'a real empty answer is believed');
});
