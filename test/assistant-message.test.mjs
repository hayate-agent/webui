import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantMessage, MAX_MESSAGE } from '../dashboard/public/ui/dashboard/assistant-message.js';
import { appTaskTitle } from '../dashboard/public/agent-app.js';

test('@ToAssistant: the message, then its context and the clicked form as data', () => {
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Tell me more' }), 'Tell me more');
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Show', params: { context: { orderId: 42 } } }), 'Show\n\nContext: {"orderId":42}');
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Show', params: { context: 'row 3' } }), 'Show\n\nContext: row 3');
  const formState = { ticket: { title: { value: 'Printer', componentType: 'Input' }, prio: { value: 'high', componentType: 'RadioGroup' } }, other: { secret: { value: 'x' } } };
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Create', formName: 'ticket', formState }), 'Create\n\nForm "ticket": {"title":"Printer","prio":"high"}', 'only the clicked form, unwrapped');
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Go', formState }), 'Go', 'no form, no form data');
});
test('@ToAssistant: nothing to send, other events, bounded size', () => {
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: '  ' }), undefined);
  assert.equal(assistantMessage({ type: 'open_url', humanFriendlyMessage: 'x' }), undefined);
  assert.equal(assistantMessage(undefined), undefined);
  const long = assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'x'.repeat(20000) });
  assert.equal(long.length, MAX_MESSAGE); assert.ok(long.endsWith('…'));
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(assistantMessage({ type: 'continue_conversation', humanFriendlyMessage: 'Hi', params: { context: cyclic } }), 'Hi', 'unserialisable context is left out');
});
test('an app task gets a chat title', () => {
  assert.equal(appTaskTitle('## Check backups\nand more'), 'Check backups');
  assert.equal(appTaskTitle('a'.repeat(100)).length, 72);
  assert.equal(appTaskTitle('\n\n'), 'Task');
});
