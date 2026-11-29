// Plain module (no JSX) so node tests can import it. PI entries carry `timestamp`; native Hayate
// agents (workspace + dashboard-api) store the receive time as `at`. Both are epoch milliseconds.
export function messageTime(message) {
  const value = message?.timestamp ?? message?.at;
  return value === undefined || value === null || value === '' ? undefined : value;
}
export function clock(timestamp, now = new Date()) {
  const date = new Date(timestamp);
  if (!timestamp || Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === now.toDateString() ? time : `${date.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${time}`;
}
