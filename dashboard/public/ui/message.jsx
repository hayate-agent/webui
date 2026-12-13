import { clock, messageTime } from './message-time.js';
import { messageStatus, renderMessageStatus } from '../message-status.js';
import { shownActions, reactionsOf, splitReply } from '../message-actions.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Transcript like PI's TUI: nothing is hidden behind a card. Assistant text flows,
// the user's message is a tinted block, a tool call is one mono line
// (`● bash  ls -la`) followed directly by its output (first lines visible, the
// rest behind "… N more lines"), thinking is muted italic text.
const PREVIEW_LINES = 10, THINKING_LINES = 8;
// Adapters and agents ship tool arguments as bounded JSON text (live events) or as
// `{ preview: "<json>" }` (history pages). Show the command/path like the PI TUI,
// never the JSON itself.
function structured(args) {
  if (args && typeof args === 'object' && Object.keys(args).length === 1 && typeof args.preview === 'string') args = args.preview;
  if (typeof args !== 'string') return args;
  const text = args.trim();
  if (!/^[{[]/.test(text)) return args;
  try { const parsed = JSON.parse(text); return parsed && typeof parsed === 'object' ? parsed : args; }
  catch {
    // Bounded text may be cut mid-JSON: recover the first string value.
    const match = /"(?:command|path|file_path|pattern|query|url)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text) ?? /"[^"]+"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
    if (!match) return args;
    try { return { command: JSON.parse(`"${match[1].replace(/\\$/, '')}"`) }; } catch { return { command: match[1] }; }
  }
}
export function preview(raw) {
  const args = structured(raw);
  if (typeof args === 'string') return args.split('\n')[0].slice(0, 160);
  if (!args || typeof args !== 'object') return '';
  const first = ['command', 'path', 'file_path', 'pattern', 'query', 'url'].map(key => args[key]).find(value => typeof value === 'string') ?? Object.values(args).find(value => typeof value === 'string') ?? '';
  const line = first.split('\n')[0];
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}
// Thinking is written in Markdown-ish text ("**Checking runs**"): show the emphasis, never the asterisks. Only `**bold**` is understood
// (React escapes everything else; no HTML from model text).
function emphasised(text) {
  return String(text ?? '').split(/\*\*([^*\n][^\n]*?)\*\*/g).map((part, index) => index % 2 ? <strong key={index}>{part}</strong> : part);
}
function Lines({ text, limit, identity, expanded, className, rich }) {
  const show = value => rich ? emphasised(value) : value;
  const lines = String(text ?? '').replace(/\n+$/, '').split('\n');
  if (lines.length <= limit) return <pre className={className}>{show(lines.join('\n'))}</pre>;
  const shown = lines.slice(0, limit).join('\n'), rest = lines.slice(limit);
  return <>
    <pre className={className}>{show(shown)}</pre>
    <details data-disclosure-id={identity} open={expanded.has(identity)} className="tui-more">
      <summary>{`… ${rest.length} more line${rest.length === 1 ? '' : 's'}`}</summary>
      <pre className={className}>{show(rest.join('\n'))}</pre>
    </details>
  </>;
}
// PI shows `Took 4.2s` / `Elapsed 4.2s`; messages carry a local time of day.
export function took(durationMs, running) {
  if (!Number.isFinite(durationMs)) return '';
  const s = durationMs / 1000;
  const text = s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
  return `${running ? 'Elapsed' : 'Took'} ${text}`;
}
/** Keeps `Elapsed` of running tools counting without re-rendering the conversation. */
export function tickElapsed(root, now = Date.now()) {
  for (const element of root.querySelectorAll('[data-since]')) element.textContent = took(Math.max(0, now - Number(element.dataset.since)), true);
}
export { clock };
function Images({ images, messageId }) {
  if (!images?.length) return null;
  return <div className="tui-images">{images.map((image, index) => <span key={index} className="tui-image" data-image-slot="" data-message-id={messageId} data-image-index={index}>
    <button type="button" className="tui-image-open">{`🖼 ${image.mimeType || 'image'} · ${Math.max(1, Math.round((image.bytes ?? 0) / 1024))} KB · show`}</button>
  </span>)}</div>;
}
export function ToolLine({ name, args, status, durationMs, startedAt }) {
  const failed = status === 'failed', running = status === 'running';
  return <div className={`tui-tool ${failed ? 'failed' : running ? 'running' : ''}`}>
    <span className="tui-mark" aria-hidden="true">{failed ? '✕' : running ? '◌' : '●'}</span>
    <span className="tui-tool-name">{name}</span>
    {args ? <span className="tui-tool-args">{name === 'bash' ? `$ ${preview(args)}` : preview(args)}</span> : null}
    {durationMs != null ? <span className="tui-tool-time">{took(durationMs, running)}</span>
      : running && Number.isFinite(startedAt) ? <span className="tui-tool-time" data-since={startedAt}>{took(Math.max(0, Date.now() - startedAt), true)}</span> : null}
  </div>;
}
// Messenger-style actions: small icons beside the message, shown on hover or keyboard focus (always on touch screens).
const ACTION_ICONS = {
  reply: <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v3" />,
  forward: <path d="m15 14 5-5-5-5M20 9H10a6 6 0 0 0-6 6v3" />,
  delete: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
  react: <><circle cx="12" cy="12" r="9" /><path d="M8.5 14a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01" /></>,
  copy: <><g className="copy-idle"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></g><path className="copy-done" d="m5 13 4 4 10-10" /></>,
};
const ACTION_LABELS = {
  reply: ['Reply', 'Quote this message in your reply'],
  react: ['React', 'React with an emoji'],
  forward: ['Forward', 'Continue from here in a new chat'],
  delete: ['Delete', 'Delete this message and everything after it'],
  copy: ['Copy', 'Copy this message to the clipboard'],
};
function Actions({ actions }) {
  return <div className="message-actions" role="toolbar" aria-label="Message actions">
    {actions.map(name => <button key={name} type="button" className={`message-action message-action-${name}`} data-message-action={name} aria-label={ACTION_LABELS[name][0]} title={ACTION_LABELS[name][1]}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ACTION_ICONS[name]}</svg>
    </button>)}
  </div>;
}
// The emojis hang on the message they belong to; a click on one takes it back (a plain label when the agent cannot take reactions back).
function Reactions({ emojis, interactive }) {
  return <div className="message-reactions" role="group" aria-label="Reactions">
    {emojis.map(emoji => interactive
      ? <button key={emoji} type="button" className="message-reaction" data-message-reaction={emoji} aria-pressed="true" aria-label={`Remove reaction ${emoji}`} title="Remove this reaction">{emoji}</button>
      : <span key={emoji} className="message-reaction">{emoji}</span>)}
  </div>;
}
// What I answered: the quoted message as a set-off bar above my text (the whole quote; long ones are folded to a few lines and open on a click).
export function ReplyQuote({ quote }) {
  return <button type="button" className="message-quote" aria-expanded="false" title="Show the whole quoted message"><span className="message-quote-text">{quote}</span></button>;
}
function UserText({ text }) {
  const { quote, body } = splitReply(text);
  return <>{quote ? <ReplyQuote quote={quote} /> : null}{body ? <div data-user-markdown-slot="" /> : null}</>;
}
export function Message({ message, expanded, actions = [] }) {
  const role = message.role === 'toolResult' ? 'Tool result' : message.role === 'assistant' ? 'Assistant' : 'You';
  const notice = message.role === 'assistant' && message.notice === true;
  // A step of thinking on its own (no answer text, no tool call) is a quiet line like in PI's TUI: no time row of its own (the time is its tooltip).
  const quiet = message.role === 'assistant' && !!message.thinking && !message.text && !message.error && !(message.toolCalls ?? []).length && !(message.images ?? []).length;
  const emojis = reactionsOf(message);
  // Every kind of agent output is a bubble, whichever model family wrote it: an answer, and a step of thinking on its own (a lighter, compact one).
  const bubble = quiet || !notice && message.role !== 'toolResult' && !!message.text && !(message.toolCalls ?? []).length;
  return <article className={`message ${message.role} ui-chat-message${notice ? ' command-notice' : ''}${quiet ? ' thinking-only' : ''}${bubble ? ' bubble' : ''}${emojis.length ? ' has-reactions' : ''}`} data-message-id={message.id} title={quiet && messageTime(message) ? clock(messageTime(message)) : undefined}>
    <span className="sr-only">{notice ? 'Command reply' : role}</span>
    {shownActions(actions, message).length ? <Actions actions={shownActions(actions, message)} /> : null}
    {emojis.length ? <Reactions emojis={emojis} interactive={actions.includes('react')} /> : null}
    {!quiet && messageTime(message) && message.role !== 'toolResult' ? <time className="tui-time" dateTime={String(messageTime(message))}>{clock(messageTime(message))}</time> : null}
    {message.thinking ? <div className="tui-thinking"><Lines text={message.thinking} limit={THINKING_LINES} identity={`${message.id}:thinking`} expanded={expanded} rich /></div> : null}
    {message.role === 'toolResult'
      ? <div className={`tui-result ${message.isError ? 'failed' : 'ok'}`}><Lines text={message.text} limit={PREVIEW_LINES} identity={`${message.id}:result`} expanded={expanded} className="tui-output" /><Images images={message.images} messageId={message.id} />{message.durationMs != null ? <div className="tui-took">{took(message.durationMs, false)}</div> : null}</div>
      : <>
        {message.text && (notice ? <p className="tui-notice" title="Reply to a command, not output of the agent"><span className="tui-notice-mark" aria-hidden="true">Command reply</span>{message.text}</p>
          : message.role === 'assistant' ? <div data-markdown-slot="" /> : <UserText text={message.text} />)}
        {message.error ? <div className="tui-result failed" role="alert"><div className="tui-output">{message.stopReason === 'aborted' ? (message.error === 'Aborted' ? 'Aborted' : `Aborted: ${message.error}`) : `Error: ${message.error}`}</div></div> : null}
        <Images images={message.images} messageId={message.id} />
        {(message.toolCalls ?? []).map(call => <ToolLine key={call.id} name={call.name} args={call.arguments} />)}
      </>}
  </article>;
}
// Static React output deliberately keeps native details interactive without one
// React root per history message. Never inject model text as raw HTML: React
// escapes it; chat Markdown uses the existing sanitized DOM renderer.
export function renderChatMessage(message, expanded, markdown, actions = []) {
  const template = document.createElement('template');
  template.innerHTML = renderToStaticMarkup(<Message message={message} expanded={expanded} actions={actions} />);
  const row = template.content.firstElementChild;
  row.querySelector('[data-markdown-slot]')?.replaceWith(markdown(message.text, { documents: message.documents }));
  row.querySelector('[data-user-markdown-slot]')?.replaceWith(markdown(splitReply(message.text).body, { live: false }));
  const badge = renderMessageStatus(messageStatus(message));
  if (badge) row.append(badge);
  if (message.truncated) row.append('Message exceeds the history preview limit.');
  return row;
}
// Live (not yet persisted) activity uses the very same markup as history.
// First sight of a running tool, per id, bounded: PI shows `Elapsed` from the start of the call.
const firstSeen = new Map();
export function renderLiveTool(tool, now = Date.now()) {
  let startedAt = tool.startedAt;
  if (tool.status === 'running' && !Number.isFinite(startedAt)) {
    if (!firstSeen.has(tool.id)) { firstSeen.set(tool.id, now); if (firstSeen.size > 64) firstSeen.delete(firstSeen.keys().next().value); }
    startedAt = firstSeen.get(tool.id);
  }
  const template = document.createElement('template');
  template.innerHTML = renderToStaticMarkup(<ToolLine name={tool.name} args={tool.arguments} status={tool.status} durationMs={tool.durationMs} startedAt={startedAt} />);
  return template.content.firstElementChild;
}
export function renderLiveThinking(text, expanded) {
  const template = document.createElement('template');
  // The live step looks exactly like a finished thinking-only message (a compact bubble).
  template.innerHTML = renderToStaticMarkup(<article className="message assistant ui-chat-message thinking-only bubble" data-live="thinking"><span className="sr-only">Assistant</span><div className="tui-thinking"><Lines text={text} limit={THINKING_LINES} identity="live:thinking" expanded={expanded} rich /></div></article>);
  return template.content.firstElementChild;
}
