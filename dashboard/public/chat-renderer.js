// Standalone presentation for clients that own navigation, transport and composer.
export { PALETTES } from './palettes.js';
export { createDock } from './dock.js';
export { sortChats, chatKey } from './chat-order.js';
import { markdown } from './markdown.js';
import { createDashboardStage, dashboardChip } from './dashboard-stage.js';
export { createWorkPanel } from './work-panel.js';
export { renderWorkDetail } from './work-detail.js';
export { renderContextMeter } from './ui/context-meter.jsx';
export { renderJobControls, jobOutcome } from './workspace-job-controls.js';
export { backgroundJobCommand } from './background-job-command.js';
import { renderChatMessage, tickElapsed } from './ui/message.jsx';
import { withDashboardContext } from './dashboard-context.js';
import { createImageLoader, hydrateImages } from './image-loader.js';
import { copyText, copyToClipboard, quoteOf } from './message-actions.js';
import { visibleLiveText } from './stream-state.js';

export function transcript(box, { request, reply, startChat, sendMessage, report }) {
  const stage = createDashboardStage({ markdown: text => markdown(text), onChange: () => box.dispatchEvent(new Event('dashboard-state')) });
  const rows = new Map(), expanded = new Set();
  const images = createImageLoader({ fetchChunk: (chunk, scope) => request('messages', { action: 'image-read', streamId: scope.streamId, ...chunk }) });
  let previous, epoch = 0;
  function clear() {
    stage.update([]); epoch++; previous = undefined; images.clear(); rows.clear(); expanded.clear(); box.replaceChildren();
  }
  function update(chat, { agentId, streamId }) {
    const identity = JSON.stringify([agentId, streamId]);
    if (previous !== identity) { clear(); previous = identity; }
    const current = epoch;
    const context = { agentId, streamId,
      request: (cap, input) => { if (epoch !== current) throw Error('Chat changed'); return request(cap, input); },
      startChat: task => { if (epoch === current) return startChat(task); },
      sendMessage: text => { if (epoch === current) return sendMessage(text); },
    };
    const messages = [...(chat.messages ?? [])];
    const activity = chat.activity;
    const live = visibleLiveText(activity?.text);
    if (activity?.thinking || live) messages.push({ role: 'assistant', id: 'live-answer', live: true, text: live, thinking: activity.thinking, at: activity.textAt });
    const tools = Object.entries(activity?.tools ?? {}).filter(([, n]) => n).map(([name,n]) => `${name} ×${n}`).join(' · ');
    if (tools) messages.push({ role: 'assistant', id: 'live-tools', live: true, thinking: tools });
    stage.update(messages.filter(m => !m.notice && typeof m.text === 'string'), { key:identity, context });
    const area = box.parentNode, follow = area.scrollHeight - area.scrollTop - area.clientHeight < 90;
    const seen = new Set(); let cursor = box.firstElementChild;
    for (const [index, m] of messages.entries()) {
      if (m.notice && m.text?.startsWith('model: ')) continue;
      const key = `${m.live ? 'live' : 'history'}:${m.id ?? index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fingerprint = JSON.stringify(m);
      let entry = rows.get(key);
      if (entry?.fingerprint !== fingerprint) {
        const row = withDashboardContext(context, () => renderChatMessage(m, expanded,
          (text, options) => markdown(text, { ...options, chip: source => dashboardChip(stage, source), live: m.role === 'assistant' && !m.notice }), ['copy','reply']));
        hydrateImages(row, images, context);
        for (const details of row.querySelectorAll('details[data-disclosure-id]')) details.ontoggle = () => {
          if (row.isConnected) expanded[details.open ? 'add' : 'delete'](details.dataset.disclosureId);
        };
        const quote = row.querySelector('.message-quote');
        if (quote) quote.onclick = () => quote.setAttribute('aria-expanded', String(quote.getAttribute('aria-expanded') !== 'true'));
        const copy = row.querySelector('[data-message-action="copy"]');
        if (copy) copy.onclick = async () => {
          try { if (!await copyToClipboard(copyText(m))) throw Error(); copy.classList.add('copied'); setTimeout(() => copy.classList.remove('copied'), 1400); }
          catch { report('Kopieren fehlgeschlagen.'); }
        };
        const respond = row.querySelector('[data-message-action="reply"]');
        if (respond) respond.onclick = () => reply(quoteOf(m));
        if (entry) { if (cursor === entry.row) cursor = entry.row.nextElementSibling; entry.row.remove(); }
        entry = { row, fingerprint }; rows.set(key, entry);
      }
      if (cursor !== entry.row) box.insertBefore(entry.row, cursor);
      cursor = entry.row.nextElementSibling;
    }
    for (const [key, entry] of rows) if (!seen.has(key)) { entry.row.remove(); rows.delete(key); }
    tickElapsed(box);
    if (follow) area.scrollTop = area.scrollHeight;
  }
  return { update, clear, stage };
}
