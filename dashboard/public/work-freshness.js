// How much the Agents panel may trust what it shows. The list is only a copy of the last answer of the agent: when the agent stops answering
// (restart, lost link, closed tab) a run that was "running" must not keep looking current. Pure, so it can be tested without a browser.
// A busy agent answers slowly and a link can blink: one slow or failed poll must not read as "the agent is gone" (that was far too quick).
export const STALE_AFTER_MS = 60000;   // a poll (every 4 s) that stays unanswered for a minute
export const STALE_AFTER_FAILURES = 6; // six failed polls in a row (about 25 s)

/** `okAt` = time of the last answer that was read (0 = none yet), `failures` = polls that failed since then. */
export function observation({ now, okAt = 0, failures = 0 }) {
  if (!okAt) return { stale: failures >= STALE_AFTER_FAILURES, since: 0 };
  return { stale: failures >= STALE_AFTER_FAILURES || now - okAt > STALE_AFTER_MS, since: okAt };
}

export const sinceText = (since, locale) => since ? new Date(since).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : '';
export const staleNotice = since => since ? `No answer from the agent since ${sinceText(since)} - the list may be out of date.` : 'The agent does not answer - the list may be out of date.';
