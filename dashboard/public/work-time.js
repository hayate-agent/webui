// When a run was last updated, for the Agents panel. Pure (no DOM): today = the time, another day = date and time.
/** `at` is epoch milliseconds; no / invalid time = ''. */
export function whenText(at, now = Date.now(), locale) {
  if (!Number.isFinite(at) || at <= 0) return '';
  const date = new Date(at), today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : date.toLocaleString(locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
/** The finished runs (not active / open) newest first: what the overview behind "+N older" lists. */
export const finishedRuns = records => (Array.isArray(records) ? records : []).filter(record => record.state !== 'active' && record.state !== 'open')
  .map((record, index) => ({ record, index })).sort((a, b) => (b.record.updatedAt || 0) - (a.record.updatedAt || 0) || a.index - b.index).map(item => item.record);
