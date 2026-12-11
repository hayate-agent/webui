// `@ToAssistant("message", context?)`, and a button without an action, send a message into the
// SAME chat the dashboard is in (OpenUI `continue_conversation`). The text is what the operator
// would have typed; the optional context and the values of the clicked form follow as data.
export const MAX_MESSAGE = 8000;
const MAX_DATA = 4000;
function unwrap(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if ('value' in value && 'componentType' in value) return unwrap(value.value);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrap(item)]));
  }
  return value;
}
function json(value) {
  try { const text = JSON.stringify(value); return text && text.length <= MAX_DATA ? text : text ? text.slice(0, MAX_DATA) + '…' : undefined; } catch { return undefined; }
}
/** The chat text for one `continue_conversation` event, or undefined when there is nothing to send. */
export function assistantMessage(event) {
  if (!event || event.type !== 'continue_conversation') return undefined;
  const base = typeof event.humanFriendlyMessage === 'string' ? event.humanFriendlyMessage.replace(/\r\n?/g, '\n').trim() : '';
  if (!base) return undefined;
  const parts = [base];
  const context = event.params?.context;
  if (context !== undefined && context !== null && context !== '') {
    const text = typeof context === 'string' ? context : json(context);
    if (text) parts.push(`Context: ${text}`);
  }
  // Only the clicked form's own fields (never the whole dashboard state).
  if (event.formName && event.formState && typeof event.formState === 'object') {
    const values = unwrap(event.formState[event.formName]);
    const text = values && typeof values === 'object' && Object.keys(values).length ? json(values) : undefined;
    if (text) parts.push(`Form "${event.formName}": ${text}`);
  }
  const message = parts.join('\n\n');
  return message.length <= MAX_MESSAGE ? message : message.slice(0, MAX_MESSAGE - 1) + '…';
}
