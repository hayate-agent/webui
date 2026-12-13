// The dashboard of a chat. The newest ```openui block(s) of the assistant are shown ABOVE the chat as one dashboard that is
// updated in place when the agent sends a new version; earlier versions are reached with the pager. In the chat itself an
// openui block is only a small chip that brings the dashboard back into view (so the chat never turns into a pile of dashboards).
import { marked } from 'marked';
import { stageButtonClass } from './ui/button-class.js';
import { withDashboardContext } from './dashboard-context.js';
import { iconAction } from './icon-action.js';
import { dockIcon } from './dock.js';
import { APP_LANG, APP_MARK, isAppSource, appSource } from './agent-app-marks.js';

const MAX_VERSIONS = 200;
export const isOpenUILang = lang => (lang ?? '').split(/\s/)[0] === 'openui';
const isAppLang = lang => (lang ?? '').split(/\s/)[0] === APP_LANG;
/** Every openui program of one message text, in order (also fences nested in lists or quotes, exactly as the chat renders them). */
export function openuiSources(text, { completeOnly = false } = {}) {
  const sources = [];
  if (typeof text !== 'string' || !(text.includes('openui') || text.includes(APP_LANG))) return sources;
  // `completeOnly` (a message still being written): only blocks whose closing fence has arrived, never a half-written program.
  const closed = token => {
    const lines = token.raw.replace(/\s+$/, '').split('\n'); const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0]); const close = lines.length > 1 && /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines.at(-1));
    return Boolean(open && close && close[1][0] === open[1][0] && close[1].length >= open[1].length);
  };
  marked.walkTokens(marked.lexer(text), token => { if (token.type === 'code' && (isOpenUILang(token.lang) || isAppLang(token.lang)) && token.text.trim() && (!completeOnly || closed(token))) sources.push(isAppLang(token.lang) ? APP_MARK + token.text : token.text); });
  return sources;
}
const fenceOf = marked => { const source = appSource(marked); const ticks = '`'.repeat(Math.max(3, ...[...source.matchAll(/`+/g)].map(match => match[0].length + 1))); return `${ticks}${isAppSource(marked) ? APP_LANG : 'openui'}\n${source}\n${ticks}`; };

export function dashboardChip(stage, source) {
  const chip = document.createElement('div'); chip.className = 'dashboard-chip';
  const text = document.createElement('span'); text.textContent = 'Dashboard · shown next to the chat';
  const open = document.createElement('button'); open.type = 'button'; open.className = stageButtonClass; open.textContent = 'Show dashboard';
  open.onclick = () => stage.show(source);
  chip.append(text, open); return chip;
}

export function createDashboardStage({ markdown, layout, onChange }) {
  const element = document.createElement('section'); element.className = 'dashboard-stage'; element.hidden = true; element.setAttribute('aria-label', 'Dashboard');
  const bar = document.createElement('div'); bar.className = 'dashboard-stage-bar';
  const title = document.createElement('strong'); title.className = 'dashboard-stage-title'; title.textContent = 'Dashboard';
  const button = (label, onclick) => { const item = document.createElement('button'); item.type = 'button'; item.className = stageButtonClass; item.textContent = label; item.onclick = onclick; return item; };
  const previous = button('', () => step(-1)), next = button('', () => step(1)), latest = button('Latest', () => select(versions.length - 1));
  previous.append(dockIcon('chevron-left')); next.append(dockIcon('chevron-right'));
  const toggle = iconAction('dashboard', 'Collapse dashboard');
  toggle.onclick = () => {
    const collapse = !isCollapsed();
    setCollapsed(collapse);
    if (collapse) element.parentElement?.querySelector('[data-dock="dashboard"]')?.focus();
  };
  // Maximise: the dashboard fills the screen except for a narrow frame; a click on the frame (or Escape) puts it back. Transient, never stored.
  const maximize = iconAction('maximize', 'Maximize dashboard', 'Show the dashboard over the whole screen. Click the frame around it, or press Escape, to go back.');
  maximize.dataset.stageMaximize = '';
  let frame;
  const setMaximized = flag => {
    if (flag === (frame !== undefined)) return;
    if (flag) {
      frame = document.createElement('div'); frame.className = 'dashboard-stage-frame'; frame.dataset.stageFrame = '';
      frame.setAttribute('aria-label', 'Back to the chat'); frame.title = 'Back to the chat';
      frame.onclick = () => setMaximized(false);
      document.body.append(frame); document.addEventListener('keydown', onKey);
    } else { frame.remove(); frame = undefined; document.removeEventListener('keydown', onKey); }
    render();
  };
  const onKey = event => { if (event.key === 'Escape' && frame) { event.preventDefault(); setMaximized(false); } };
  maximize.onclick = () => setMaximized(frame === undefined);
  previous.setAttribute('aria-label', 'Previous dashboard version'); next.setAttribute('aria-label', 'Next dashboard version');
  const position = document.createElement('span'); position.className = 'dashboard-stage-position'; position.setAttribute('role', 'status');
  const pager = document.createElement('div'); pager.className = 'dashboard-stage-pager';
  pager.append(previous, position, next); bar.append(title, pager, latest, maximize, toggle);
  const content = document.createElement('div'); content.className = 'dashboard-stage-body';
  element.append(bar, content);
  let versions = [], index = -1, selectedId, key, context, shownSignature, fresh = false;
  // Folded away PER CHAT (the dock brings it back). Without a layout state (tests) it lasts for this object only.
  let local = false;
  const isCollapsed = () => key !== undefined && layout ? layout.dashboardCollapsed(key) === true : local;
  const setCollapsed = flag => { if (key !== undefined && layout) layout.setDashboardCollapsed(key, flag); else local = flag; render(); };
  const cache = new Map();
  const sourcesOf = message => {
    const hit = cache.get(message.id); if (hit && hit.text === message.text) return hit.sources;
    const sources = openuiSources(message.text, { completeOnly: message.live === true }); cache.set(message.id, { text: message.text, sources }); return sources;
  };
  function select(target) {
    if (target < 0 || target >= versions.length) return;
    index = target; selectedId = target === versions.length - 1 ? undefined : versions[target].id; fresh = false; render();
  }
  const step = delta => select(index + delta);
  function render() { draw(); onChange?.(); }
  function draw() {
    const collapsed = isCollapsed();
    element.hidden = !versions.length;
    if (!versions.length && frame) { frame.remove(); frame = undefined; document.removeEventListener('keydown', onKey); element.classList.remove('is-maximized'); }
    if (!versions.length) { element.parentElement?.classList.remove('chat-hidden'); content.replaceChildren(); shownSignature = undefined; return; }
    const version = versions[index];
    position.textContent = `Version ${index + 1} of ${versions.length}`;
    previous.disabled = index <= 0; next.disabled = index >= versions.length - 1;
    latest.hidden = index >= versions.length - 1; latest.textContent = fresh ? 'Latest · new' : 'Latest';
    const chatHidden = layout?.chatHidden(key) === true && !collapsed;
    element.dataset.chatHidden = chatHidden ? 'true' : 'false';
    element.parentElement?.classList.toggle('chat-hidden', chatHidden);
    if (collapsed && frame) { frame.remove(); frame = undefined; document.removeEventListener('keydown', onKey); }
    element.classList.toggle('is-maximized', frame !== undefined);
    const label = frame ? 'Restore dashboard size' : 'Maximize dashboard';
    maximize.setAttribute('aria-label', label); maximize.setAttribute('aria-pressed', String(frame !== undefined)); maximize.replaceChildren(dockIcon(frame ? 'restore' : 'maximize'));
    element.classList.toggle('is-collapsed', collapsed); content.hidden = collapsed;
    const toggleLabel = collapsed ? 'Expand dashboard' : 'Collapse dashboard';
    toggle.setAttribute('aria-label', toggleLabel); toggle.title = toggleLabel;
    previous.hidden = next.hidden = position.hidden = maximize.hidden = collapsed;
    if (collapsed) latest.hidden = true;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    if (collapsed) { content.replaceChildren(); shownSignature = undefined; return; }
    const signature = JSON.stringify([key, version.id, version.sources]);
    if (signature === shownSignature) return;   // same dashboard again: leave it running (no flicker, no lost query state)
    shownSignature = signature;
    content.replaceChildren(...version.sources.map(source => withDashboardContext(context, () => markdown(fenceOf(source)))));
  }
  return {
    element,
    /** `messages` in display order; `chat` = { key, context } (the agent the dashboard talks to). Call with [] when no chat is shown. */
    update(messages, chat = {}) {
      if (chat.key !== key && frame) setMaximized(false);
      if (chat.key !== key) { key = chat.key; selectedId = undefined; index = -1; shownSignature = undefined; fresh = false; cache.clear(); }
      context = chat.context;
      const found = [];
      for (const message of messages ?? []) if (message.role === 'assistant') { const sources = sourcesOf(message); if (sources.length) found.push({ id: message.id, at: message.at ?? message.timestamp, sources }); }
      versions = found.slice(-MAX_VERSIONS);
      for (const id of [...cache.keys()]) if (!(messages ?? []).some(message => message.id === id)) cache.delete(id);
      if (selectedId !== undefined) { const at = versions.findIndex(version => version.id === selectedId); if (at < 0) selectedId = undefined; else { index = at; fresh = fresh || versions.length - 1 > at; } }
      if (selectedId === undefined) index = versions.length - 1;
      render();
    },
    /** The chip of a block in the chat: bring that version (or, for a block still being written, the latest) into view. */
    show(source) {
      const wanted = String(source ?? '').trim();
      let target = -1; for (let i = versions.length - 1; i >= 0; i--) if (versions[i].sources.some(entry => entry.trim() === wanted)) { target = i; break; }
      if (target < 0) target = versions.length - 1;
      if (isCollapsed()) setCollapsed(false);
      select(target); element.scrollIntoView?.({ block: 'nearest' }); return true;
    },
    /** Draw again (a layout choice changed elsewhere). */
    refresh() { render(); },
    get versions() { return versions.length; },
    /** What the dock needs: is there a dashboard, is it folded away, is the chat beside it hidden. */
    get state() { return { versions: versions.length, collapsed: isCollapsed(), chatHidden: layout?.chatHidden(key) === true && !isCollapsed(), key }; },
    setCollapsed,
    toggleChat() { if (key !== undefined && layout) layout.setChatHidden(key, !layout.chatHidden(key)); render(); },
  };
}
