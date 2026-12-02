// Order of the PI session picker. Plain module (no JSX) so node tests can import it.
export const SORTS = [
  { value: 'recent', label: 'Last active (newest first)' },
  { value: 'oldest', label: 'Last active (oldest first)' },
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'folder', label: 'Folder (A–Z)' },
];
const time = session => Number.isFinite(session.updatedAt) ? session.updatedAt : Number.isFinite(session.mtime) ? session.mtime : undefined;
const text = value => String(value ?? '').toLocaleLowerCase();
const byText = (a, b) => text(a).localeCompare(text(b));
// Sessions without a time always come last, whatever the direction. The order never depends on the input order.
export function sortSessions(sessions, mode = 'recent') {
  const stable = [...sessions].map((session, index) => ({ session, index }));
  const compare = ({ session: a, index: i }, { session: b, index: j }) => {
    if (mode === 'name') return byText(a.name, b.name) || byText(a.cwd, b.cwd) || i - j;
    if (mode === 'folder') return byText(a.cwd, b.cwd) || (time(b) ?? 0) - (time(a) ?? 0) || i - j;
    const x = time(a), y = time(b);
    if (x === undefined || y === undefined) return x === y ? i - j : x === undefined ? 1 : -1;
    return (mode === 'oldest' ? x - y : y - x) || i - j;
  };
  return stable.sort(compare).map(item => item.session);
}
export function sessionTime(session, locale, now = new Date()) {
  const value = time(session);
  if (value === undefined) return undefined;
  const date = new Date(value); if (Number.isNaN(date.getTime())) return undefined;
  const sameDay = date.toDateString() === now.toDateString();
  return { iso: date.toISOString(), text: sameDay ? date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) };
}
