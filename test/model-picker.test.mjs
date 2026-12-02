import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterModels, levelsOf, chooseModel, chooseLevel } from '../dashboard/public/model-choice.js';

const MODELS = [
  { ref: 'anthropic/claude-opus', reasoning: ['off', 'minimal', 'low', 'medium', 'high'] },
  { ref: 'openai/gpt-5', reasoning: ['off', 'low', 'high', 'xhigh'] },
  { ref: 'local/plain', reasoning: ['off'] },
];
test('search: every word must match, the current model stays first, junk input is harmless', () => {
  assert.deepEqual(filterModels(MODELS, '', 'openai/gpt-5').map(m => m.ref), ['openai/gpt-5', 'anthropic/claude-opus', 'local/plain']);
  assert.deepEqual(filterModels(MODELS, 'OPUS anth').map(m => m.ref), ['anthropic/claude-opus']);
  assert.deepEqual(filterModels(MODELS, 'opus gpt'), []);
  assert.deepEqual(filterModels(undefined, 'x'), []); assert.deepEqual(filterModels(MODELS, null).length, 3);
});
test('levels: only what the model offers, in PI order; an unknown model offers none', () => {
  assert.deepEqual(levelsOf(MODELS, 'openai/gpt-5'), ['off', 'low', 'high', 'xhigh']);
  assert.deepEqual(levelsOf([{ ref: 'a/b', reasoning: ['high', 'off', 'low'] }], 'a/b'), ['off', 'low', 'high'], 'PI order, whatever order the agent lists');
  assert.deepEqual(levelsOf(MODELS, 'nobody/x'), []); assert.deepEqual(levelsOf(null, 'x'), []);
});
test('choosing a model keeps the level when offered, else drops to the nearest LOWER one, never higher', () => {
  assert.deepEqual(chooseModel(MODELS, 'anthropic/claude-opus', 'low'), { model: 'anthropic/claude-opus' });
  assert.deepEqual(chooseModel(MODELS, 'openai/gpt-5', 'medium'), { model: 'openai/gpt-5', thinking: 'low' });
  assert.deepEqual(chooseModel(MODELS, 'local/plain', 'high'), { model: 'local/plain', thinking: 'off' });
  assert.deepEqual(chooseModel(MODELS, 'openai/gpt-5', undefined), { model: 'openai/gpt-5', thinking: 'off' }, 'unknown current level starts at the lowest');
  assert.equal(chooseModel(MODELS, 'nobody/x', 'low'), undefined);
});
test('choosing a level: only an offered, different one is sent', () => {
  assert.deepEqual(chooseLevel(MODELS, 'openai/gpt-5', 'high', 'low'), { thinking: 'high' });
  assert.equal(chooseLevel(MODELS, 'openai/gpt-5', 'low', 'low'), undefined);
  assert.equal(chooseLevel(MODELS, 'openai/gpt-5', 'medium', 'low'), undefined);
});
