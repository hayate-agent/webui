import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentManagement } from '../dashboard/public/agent-management.js';
import { createAgentControls } from '../dashboard/public/agent-controls.js';

function fixture() {
  const calls = [], fields = [], menus = []; let save;
  const ui = createAgentManagement({
    formDialog: (title, build) => { save = build({}, { close() {} }); },
    field: (form, label, value = '') => { const input = { value }; fields.push({ label, input }); return input; },
    peerRequest: (...args) => { calls.push(args); return Promise.resolve({}); },
    snapshot: () => ({ settings: { model: 'global/model', thinking: 'high', instructions: 'Inherited' } }),
    refresh: async () => {}, confirmAction: async () => true,
    popup: (event, items) => menus.push(items), hideProject() {}, newChat() {}, createProject() {},
  });
  return { ui, calls, fields, menus, save: () => save() };
}

test('object settings remain overrides, never copies of inherited global defaults', async () => {
  for (const kind of ['project', 'stream']) {
    const f = fixture(); f.ui.settings(kind, { id: 'id' }, 'agent');
    assert.deepEqual(f.fields.map(f => f.input.value), ['', '', '']);
    f.fields[2].input.value = 'Only this override'; await f.save();
    const input = f.calls[0][2];
    assert.deepEqual(kind === 'project' ? input.patch.settings : input.settings, { instructions: 'Only this override' });
  }
  const f = fixture(); f.ui.settings('global', undefined, 'agent');
  assert.deepEqual(f.fields.map(f => f.input.value), ['global/model', 'high', 'Inherited']);
  await f.save(); assert.equal(f.calls[0][1], 'projects'); assert.equal(f.calls[0][2].action, 'settings');
});

test('manage-only agents can update existing projects but are not offered project creation', () => {
  const f = fixture();
  f.ui.projectMenu({ id: 'p' }, {}, 'agent', { features: ['project-manage-v1'] });
  assert.ok(f.menus[0].some(([name]) => name === 'Archive'));
  assert.ok(!f.menus[0].some(([name]) => name === 'New subproject'));
  f.ui.projectMenu({ id: 'p' }, {}, 'agent', { features: ['project-manage-v1', 'project-create-v1'] });
  assert.ok(f.menus[1].some(([name]) => name === 'New subproject'));
});

test('protocol-capable own agent uses neutral controls, never legacy local aliases', async () => {
  const calls = [];
  const controls = createAgentControls({ featuresOf: () => ['turn-control-v1', 'order-control-v1', 'orders-list-v1', 'session-model-v1'], capabilities: () => ({ 'local-agent-protocol-v1': 1 }),
    peerRequest: (...args) => { calls.push(args); return Promise.resolve({}); }, request: () => assert.fail('legacy route') });
  for (const id of ['local', 'remote']) {
    assert.equal(controls.canStop(id), true); assert.equal(controls.canControlOrders(id), true); assert.equal(controls.canListOrders(id), true); assert.equal(controls.canPickModel(id), true);
    await controls.stop(id, 'chat'); await controls.controlOrder(id, 'chat', 'order', 'stop'); await controls.listOrders(id); await controls.models(id, 'chat'); await controls.chooseModel(id, 'chat', { thinking: 'high' });
  }
  assert.deepEqual(calls.slice(0, 5).map(([, ...args]) => args), calls.slice(5).map(([, ...args]) => args));
});
