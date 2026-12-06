import test from 'node:test';
import assert from 'node:assert/strict';
import { renderUnresolvedActions } from '../dashboard/public/work-unresolved-actions.js';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.classList = { add() {} }; this.textContent = ''; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
}
globalThis.document = { createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag) };
const text = node => [node.textContent, ...node.children.map(text)].join(' ');

test('order detail displays public unresolved action fields only', () => {
  const root = new Element('div');
  renderUnresolvedActions(root, [
    { turnId: 'turn-one', id: 'action-one', name: 'write-file', state: 'pending', arguments: 'SECRET_ARGUMENT', result: 'SECRET_RESULT' },
    { turnId: 'turn-two', id: 'action-two', name: 'send-message', state: 'unknown', args: 'SECRET_ARGS', output: 'SECRET_OUTPUT' },
  ]);
  const content = text(root);
  for (const value of ['Unresolved actions', 'Pending · write-file', 'Unknown · send-message', 'turn-one', 'action-one', 'turn-two', 'action-two']) assert.ok(content.includes(value), value);
  for (const value of ['SECRET_ARGUMENT', 'SECRET_RESULT', 'SECRET_ARGS', 'SECRET_OUTPUT']) assert.ok(!content.includes(value), value);
});

test('older records without unresolvedActions render normally', () => {
  const root = new Element('div');
  assert.doesNotThrow(() => renderUnresolvedActions(root, undefined));
  assert.equal(root.children.length, 0);
});
