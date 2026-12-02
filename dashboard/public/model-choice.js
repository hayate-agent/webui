// Pure rules of the header model picker (no DOM): what the list shows for a search, which reasoning
// levels a model offers, what a click changes. The agent has the final say (it refuses what it does not offer).
export const LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Models whose reference contains every word typed (case-insensitive); the current model stays first. */
export function filterModels(models, query, current) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (Array.isArray(models) ? models : []).filter(item => words.every(word => item.ref.toLowerCase().includes(word)));
  return [...hits.filter(item => item.ref === current), ...hits.filter(item => item.ref !== current)];
}
/** The levels the model offers, in PI's order. An unknown model offers none. */
export function levelsOf(models, ref) {
  const entry = (Array.isArray(models) ? models : []).find(item => item.ref === ref);
  return entry ? LEVEL_ORDER.filter(level => entry.reasoning.includes(level)) : [];
}
/**
 * What choosing `ref` sends: the model, and the reasoning level only when the current one is not offered by
 * the new model (it then drops to the nearest lower level the model offers - never silently to a higher one).
 */
export function chooseModel(models, ref, currentThinking) {
  const levels = levelsOf(models, ref);
  if (!levels.length) return undefined;
  if (levels.includes(currentThinking)) return { model: ref };
  const wanted = LEVEL_ORDER.indexOf(currentThinking);
  const lower = levels.filter(level => LEVEL_ORDER.indexOf(level) <= wanted);
  return { model: ref, thinking: (lower.length ? lower.at(-1) : levels[0]) };
}
/** What choosing a level sends; undefined when the model does not offer it or it is already set. */
export function chooseLevel(models, ref, level, currentThinking) {
  return level !== currentThinking && levelsOf(models, ref).includes(level) ? { thinking: level } : undefined;
}
