// Model and reasoning of ONE chat (neutral feature `session-model-v1`): the list the operator may pick from, and the check of a choice.
// Pure functions: the TUI connector (extension), the RPC owner and the gateway all use them, so every kind of PI session answers alike.
export const LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const MAX_MODELS = 400;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,80}\/[A-Za-z0-9][A-Za-z0-9._:@+\/-]{0,160}$/;

/** The reasoning levels a model supports: same rule as PI's own picker (no reasoning = only "off"; xhigh/max only when the model maps them). */
export function supportedLevels(model) {
  if (!model?.reasoning) return ['off'];
  return LEVELS.filter(level => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}
/** `[{ref, reasoning}]` from PI model objects ({provider, id, reasoning, thinkingLevelMap}); junk entries are dropped, the list is bounded. */
export function choices(models) {
  const seen = new Set(), list = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.provider !== 'string' || typeof model?.id !== 'string') continue;
    const ref = `${model.provider}/${model.id}`;
    if (!REF.test(ref) || seen.has(ref)) continue;
    seen.add(ref); list.push({ ref, reasoning: supportedLevels(model) });
    if (list.length >= MAX_MODELS) break;
  }
  return list;
}
/** What the chat uses now, as the same plain shape on every agent kind. */
export const currentChoice = (model, thinking) => ({ model: model?.provider && model?.id ? `${model.provider}/${model.id}` : null, thinking: typeof thinking === 'string' && LEVELS.includes(thinking) ? thinking : null });
/** Check a choice against the list and the current model: `{ model?: ref, thinking?: level }` or `{ refused }`. The shape of the answer never contains more than the request. */
export function checkChoice(list, current, { model, thinking } = {}) {
  if (model === undefined && thinking === undefined) return { refused: 'nothing-chosen' };
  const only = value => value === undefined || typeof value === 'string' && value.length <= 200;
  if (!only(model) || !only(thinking)) return { refused: 'invalid' };
  const entry = list.find(item => item.ref === (model ?? current?.model));
  if (model !== undefined && !entry) return { refused: 'unknown-model' };
  if (thinking !== undefined && (!LEVELS.includes(thinking) || entry && !entry.reasoning.includes(thinking))) return { refused: 'unsupported-reasoning' };
  return { ...(model !== undefined ? { model } : {}), ...(thinking !== undefined ? { thinking } : {}) };
}
