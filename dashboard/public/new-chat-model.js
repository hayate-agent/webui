// Pure rules (no DOM, no requests) for the model/effort chosen BEFORE a new chat exists. The choice is applied to the
// created chat before its first message. When that apply has an unknown outcome (lost answer, reload mid-request), the
// chat's own state is authoritative: it is read, never re-written automatically.

/** What is sent for a choice: only the string fields (`model`, `thinking`); a null/unknown default is not a choice. */
export function choiceToSend(choice) {
  return Object.fromEntries(Object.entries(choice && typeof choice === 'object' ? choice : {}).filter(([, value]) => typeof value === 'string'));
}

/**
 * Compare the wanted choice with the chat's authoritative `current` ({ model, thinking }).
 * - 'confirmed': every chosen field is reported with exactly that value;
 * - 'differs':   a chosen field is reported with another value;
 * - 'unknown':   no usable state (read failed, or a chosen field is not reported).
 */
export function modelOutcome(wanted, current) {
  if (!current || typeof current !== 'object') return 'unknown';
  let unknown = false;
  for (const [field, value] of Object.entries(choiceToSend(wanted))) {
    if (typeof current[field] !== 'string') unknown = true;
    else if (current[field] !== value) return 'differs';
  }
  return unknown ? 'unknown' : 'confirmed';
}

/**
 * Outcome of a READ BACK (`models`) after an apply whose own answer did not report the state (lost answer, reload,
 * accepted-only). A read can show a difference, but it cannot confirm: an agent may report the REQUESTED choice there
 * (Hayate's workspace records `/model` + `/reasoning` as delivered even when the session refused them). A match is
 * therefore 'unverified' - handed over for inspection, never sent automatically.
 */
export function readBackOutcome(wanted, current) {
  const outcome = modelOutcome(wanted, current);
  return outcome === 'confirmed' ? 'unverified' : outcome;
}

/** Human-readable `model · effort`. */
export function describeChoice(choice) {
  const model = typeof choice?.model === 'string' ? choice.model : 'unknown model';
  return typeof choice?.thinking === 'string' ? `${model} · ${choice.thinking}` : model;
}

/** The notice shown when the new chat is handed over for inspection instead of being sent to. */
export function handoverMessage(outcome, wanted, current) {
  const tail = 'It was not applied again and nothing was sent; your message was moved to the new chat. Check the model in the chat header, then send.';
  if (outcome === 'differs') return `The new chat runs ${describeChoice(current)}, not the chosen ${describeChoice(wanted)}. ${tail}`;
  if (outcome === 'unverified') return `The new chat reports ${describeChoice(current)}, but the agent did not confirm that this choice was applied (look for a /model or /reasoning warning in the chat). ${tail}`;
  if (outcome === 'refused') return `The agent refused the model choice ${describeChoice(wanted)} for the new chat. ${tail}`;
  return `The model choice ${describeChoice(wanted)} for the new chat could not be confirmed. ${tail}`;
}
