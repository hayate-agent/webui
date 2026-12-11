// Messenger-style actions beside every message: Reply (quote it in the composer), Forward (new chat from here), Delete (this message and everything after).
// ONE module decides which actions exist and what Reply puts into the composer, for every agent kind (relay and local alike).

export const FORWARD_FEATURE = 'fork-at-message-v1';
export const DELETE_FEATURE = 'rewind-from-message-v1';
export const REACT_FEATURE = 'reactions-v1';
/** The emojis the picker offers. Acknowledging ones (thumbs up, check ...) only stay on the message; the agent is woken by the others. */
export const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🤔', '🙏', '🔥'];
export const QUOTE_LIMIT = 100000;   // a reply quotes the WHOLE message; this only guards against absurd sizes

/** Reply and Copy work everywhere (they only use what the page already has); Forward / Delete only where the agent announces the neutral feature. */
export const actionsFor = features => {
  const known = new Set(Array.isArray(features) ? features : []);
  return ['reply', ...(known.has(REACT_FEATURE) ? ['react'] : []), ...(known.has(FORWARD_FEATURE) ? ['forward'] : []), 'copy', ...(known.has(DELETE_FEATURE) ? ['delete'] : [])];
};

/** The emojis hanging on a message, each once, in the order they were added. */
export const reactionsOf = message => {
  const seen = new Set();
  return (Array.isArray(message?.reactions) ? message.reactions : []).filter(item => typeof item?.emoji === 'string' && !seen.has(item.emoji) && seen.add(item.emoji)).map(item => item.emoji);
};

/** Rows that are part of the conversation and not a placeholder (live text, pending receipt, tool output) carry actions. */
export const hasActions = message => Boolean(message?.id) && message.role !== 'toolResult' && !message.live && !message.pendingReceipt && !String(message.id).startsWith('live-') && !String(message.id).startsWith('pending:');

/** A message of the conversation (not a placeholder: live text, pending receipt) can be copied when it says something; tool output too. */
export const copyable = message => Boolean(message?.id) && !message.live && !message.pendingReceipt && !String(message.id).startsWith('live-') && !String(message.id).startsWith('pending:') && quotedText(message) !== '';

/** A timestamped assistant preview can be quoted or copied, but has no durable ID to mutate. */
export const shownActions = (actions, message) => {
  if (message?.live && message.role === 'assistant' && message.at && quotedText(message)) return actions.filter(name => name === 'reply' || name === 'copy');
  return hasActions(message) ? actions.filter(name => (name !== 'copy' || copyable(message)) && (name !== 'react' || message.role === 'assistant')) : copyable(message) && actions.includes('copy') ? ['copy'] : [];
};

/** What a message says: its text, or (a thinking-only message) its thinking. */
export const quotedText = message => String(message?.text?.trim() ? message.text : message?.thinking ?? '').trim();

/** The message as a markdown quote, bounded; empty when there is nothing to quote (an image-only message). */
export const quoteOf = message => {
  const text = quotedText(message);
  if (!text) return '';
  const cut = text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT).trimEnd()}…` : text;
  return cut.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
};

/** What Reply remembers about the message it answers: its whole text (never a part). Nothing to quote (image only) = no reply target. */
export const replyTarget = message => {
  const text = quotedText(message);
  return message?.id && text ? { id: message.id, role: message.role === 'assistant' ? 'assistant' : 'user', text: text.length > QUOTE_LIMIT ? text.slice(0, QUOTE_LIMIT) : text } : undefined;
};
/** The text that goes to the agent: the whole quoted message as a markdown quote, a blank line, then what was typed. Every agent understands it as it is.
 * Commands (`/stop`, `/status` ...) never carry a quote: they would stop being commands. */
export const withReply = (typed, target) => {
  const body = String(typed ?? '');
  if (!target?.text || body.trim().startsWith('/')) return body;
  return `${target.text.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n')}\n\n${body}`;
};
/** The other way round, for showing a sent message: a leading markdown quote becomes the quote bar, the rest is the message. */
export const splitReply = text => {
  const lines = String(text ?? '').split('\n');
  let end = 0;
  while (end < lines.length && /^>( |$)/.test(lines[end])) end++;
  if (!end || (end < lines.length && lines[end] !== '')) return { quote: '', body: String(text ?? '') };
  return { quote: lines.slice(0, end).map(line => line.replace(/^> ?/, '')).join('\n'), body: lines.slice(end + 1).join('\n') };
};

/** The whole text of a message for the clipboard (not the bounded quote): exactly what the message says. */
export const copyText = message => quotedText(message);

/**
 * Put text on the clipboard. The async Clipboard API first (secure pages); when it is missing or refused (focus, permissions, plain http)
 * a hidden textarea and `execCommand('copy')` as the fallback. Resolves true when one of them worked, false otherwise: never throws.
 */
export async function copyToClipboard(text, { clipboard = globalThis.navigator?.clipboard, doc = globalThis.document } = {}) {
  if (!text) return false;
  try { if (clipboard?.writeText) { await clipboard.writeText(text); return true; } } catch { /* fall through to the old way */ }
  if (!doc?.body || typeof doc.execCommand !== 'function') return false;
  const holder = doc.createElement('textarea');
  holder.value = text; holder.setAttribute('readonly', ''); holder.setAttribute('aria-hidden', 'true'); holder.tabIndex = -1;
  holder.className = 'clipboard-holder';
  const active = doc.activeElement;
  doc.body.append(holder);
  try { holder.select(); holder.setSelectionRange?.(0, text.length); return doc.execCommand('copy') === true; }
  catch { return false; }
  finally { holder.remove(); try { active?.focus?.({ preventScroll: true }); } catch { /* element gone */ } }
}
