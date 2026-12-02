import test from 'node:test';
import assert from 'node:assert/strict';
import { supportedLevels, choices, currentChoice, checkChoice, MAX_MODELS } from '../pi-adapter/model-choice.mjs';

const plain = { provider: 'p', id: 'plain', reasoning: false };
const thinker = { provider: 'p', id: 'thinker', reasoning: true };
const mapped = { provider: 'q', id: 'big/model-x', reasoning: true, thinkingLevelMap: { minimal: null, xhigh: 'x', max: 'm' } };
test('levels follow PI: none without reasoning; xhigh and max only when mapped; null removes a level', () => {
  assert.deepEqual(supportedLevels(plain), ['off']); assert.deepEqual(supportedLevels(undefined), ['off']);
  assert.deepEqual(supportedLevels(thinker), ['off', 'minimal', 'low', 'medium', 'high']);
  assert.deepEqual(supportedLevels(mapped), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(supportedLevels({ reasoning: true, thinkingLevelMap: { xhigh: 'x' } }), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
});
test('the list: a ref keeps a slash in the model id, duplicates and junk are dropped, bounded', () => {
  const list = choices([plain, thinker, mapped, thinker, null, { provider: 'p' }, { provider: 5, id: 'x' }, { provider: 'has space', id: 'x' }, { provider: 'a', id: '' }]);
  assert.deepEqual(list.map(item => item.ref), ['p/plain', 'p/thinker', 'q/big/model-x']);
  assert.equal(choices(Array.from({ length: MAX_MODELS + 20 }, (_, i) => ({ provider: 'p', id: 'm' + i }))).length, MAX_MODELS);
  assert.deepEqual(choices(undefined), []); assert.deepEqual(choices('x'), []);
});
test('current: plain refs and levels only', () => {
  assert.deepEqual(currentChoice(thinker, 'high'), { model: 'p/thinker', thinking: 'high' });
  assert.deepEqual(currentChoice(undefined, undefined), { model: null, thinking: null });
  assert.deepEqual(currentChoice(thinker, 'turbo'), { model: 'p/thinker', thinking: null });
});
test('a choice is checked against the list and the model it applies to', () => {
  const list = choices([plain, thinker, mapped]), now = { model: 'p/plain', thinking: 'off' };
  assert.deepEqual(checkChoice(list, now, { model: 'p/thinker', thinking: 'high' }), { model: 'p/thinker', thinking: 'high' });
  assert.deepEqual(checkChoice(list, now, { thinking: 'off' }), { thinking: 'off' });
  assert.deepEqual(checkChoice(list, now, { thinking: 'high' }), { refused: 'unsupported-reasoning' }, 'the current model has none');
  assert.deepEqual(checkChoice(list, now, { model: 'p/thinker', thinking: 'max' }), { refused: 'unsupported-reasoning' });
  assert.deepEqual(checkChoice(list, now, { model: 'q/big/model-x', thinking: 'max' }), { model: 'q/big/model-x', thinking: 'max' });
  assert.deepEqual(checkChoice(list, now, { model: 'nobody/none' }), { refused: 'unknown-model' });
  assert.deepEqual(checkChoice(list, now, { thinking: 'turbo' }), { refused: 'unsupported-reasoning' });
  assert.deepEqual(checkChoice(list, { model: null }, { thinking: 'low' }), { thinking: 'low' }, 'no current model known: only the level word is checked');
  assert.deepEqual(checkChoice(list, now, {}), { refused: 'nothing-chosen' }); assert.deepEqual(checkChoice(list, now), { refused: 'nothing-chosen' });
  for (const bad of [{ model: 5 }, { thinking: ['high'] }, { model: 'x'.repeat(201) }]) assert.deepEqual(checkChoice(list, now, bad), { refused: 'invalid' }, JSON.stringify(bad));
});
