// How much the Agents panel may trust what it shows. The list is only a copy of the last answer of the agent: when the agent stops answering
// (restart, lost link, closed tab) a run that was "running" must not keep looking current. Pure, so it can be tested without a browser.
export const STALE_AFTER_MS = 15000;   // a few polls (every 4 s) without an answer
export const STALE_AFTER_FAILURES = 2;

/** `okAt` = time of the last answer that was read (0 = none yet), `failures` = polls that failed since then. */
export function observation({ now, okAt = 0, failures = 0 }) {
  if (!okAt) return { stale: failures >= STALE_AFTER_FAILURES, since: 0 };
  return { stale: failures >= STALE_AFTER_FAILURES || now - okAt > STALE_AFTER_MS, since: okAt };
}

export const sinceText = (since, locale) => since ? new Date(since).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : '';
export const staleNotice = since => since ? `No answer from the agent since ${sinceText(since)} - the list may be out of date.` : 'The agent does not answer - the list may be out of date.';
