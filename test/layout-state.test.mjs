import test from 'node:test';
import assert from 'node:assert/strict';
import { createLayoutState, layoutKey } from '../dashboard/public/layout-state.js';

const memory = (initial) => { const map = new Map(initial ? [['hayate.layout.v1', initial]] : []); return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => { map.set(key, value); } }; };

test('no choice means default; a choice is per chat and survives a new page', () => {
  const storage = memory(); const a = createLayoutState(storage);
  assert.equal(a.panelCollapsed('x:1'), undefined); assert.equal(a.chatHidden('x:1'), false); assert.equal(a.sideCollapsed(), false);
  a.setPanelCollapsed('x:1', true); a.setPanelCollapsed('x:2', false); a.setChatHidden('x:1', true); a.setSideCollapsed(true);
  const b = createLayoutState(storage);
  assert.equal(b.panelCollapsed('x:1'), true); assert.equal(b.panelCollapsed('x:2'), false, 'an explicit "shown" is a choice too'); assert.equal(b.panelCollapsed('x:3'), undefined);
  assert.equal(b.chatHidden('x:1'), true); assert.equal(b.chatHidden('x:2'), false); assert.equal(b.sideCollapsed(), true);
});
test('showing the chat again forgets the choice (the default is shown)', () => {
  const storage = memory(); const a = createLayoutState(storage); a.setChatHidden('x:1', true); a.setChatHidden('x:1', false);
  assert.equal(JSON.parse(storage.map.get('hayate.layout.v1')).chat['x:1'], undefined);
});
test('bounded: the newest 300 chats are kept; long or empty keys are refused', () => {
  const storage = memory(); const a = createLayoutState(storage);
  for (let i = 0; i < 320; i++) a.setPanelCollapsed('k' + i, true);
  const saved = JSON.parse(storage.map.get('hayate.layout.v1')).panel; assert.equal(Object.keys(saved).length, 300); assert.equal(saved.k0, undefined); assert.equal(saved.k319, true);
  a.setPanelCollapsed('', true); a.setPanelCollapsed('x'.repeat(201), true); a.setPanelCollapsed(undefined, true); assert.equal(Object.keys(JSON.parse(storage.map.get('hayate.layout.v1')).panel).length, 300);
});
test('damaged or hostile storage is ignored; a missing or full storage still works for this page', () => {
  for (const raw of ['{', 'null', '[]', '"x"', JSON.stringify({ side: 'yes', panel: { a: 'no', b: true, ['x'.repeat(300)]: true }, chat: [] })]) {
    const state = createLayoutState(memory(raw)); assert.equal(state.sideCollapsed(), false); assert.equal(state.chatHidden('a'), false); assert.equal(state.panelCollapsed('a'), undefined);
  }
  assert.equal(createLayoutState(memory(JSON.stringify({ panel: { b: true } }))).panelCollapsed('b'), true);
  const none = createLayoutState(undefined); none.setPanelCollapsed('a', true); assert.equal(none.panelCollapsed('a'), true);
  const full = createLayoutState({ getItem: () => null, setItem: () => { throw Error('quota'); } }); full.setChatHidden('a', true); assert.equal(full.chatHidden('a'), true);
});
test('listeners are told about every change and can leave', () => {
  const a = createLayoutState(memory()); let calls = 0; const off = a.onChange(() => calls++);
  a.setSideCollapsed(true); a.setPanelCollapsed('a', true); assert.equal(calls, 2); off(); a.setSideCollapsed(false); assert.equal(calls, 2);
});
test('the panel key and the dashboard key are the same string', () => {
  assert.equal(layoutKey('agent\u0000chat'), 'agent:chat'); assert.equal(layoutKey('local\u0000c1'), 'local:c1'); assert.equal(layoutKey(undefined), undefined);
});
