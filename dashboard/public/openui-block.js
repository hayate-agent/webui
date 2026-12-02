// ```openui fences in assistant messages become live UI. Until the lazily loaded bundle is there
// (or when it fails) the program stays visible as code. Tools: none in this step, so a block can
// show layout and values but a Query/Mutation reports "tool not found" (tool access = later step,
// governed by HAYATE_DASHBOARD_TOOLS, see docs/DASHBOARD-TOOLS.md).
import { loadDashboard } from './dashboard-loader.js';
import { loadDashboardToolMode } from './dashboard-mode.js';
import { getDashboardContext } from './dashboard-context.js';
import { connectDashboardTools } from './dashboard-bridge.js';

export const MAX_LIVE_BLOCKS = 12;
const live = new Set();
// Blocks that were released to save memory. They are drawn again as soon as they come near the screen.
const parked = new Set();
let watcher;

export function isOpenUIFence(code) { return /(^|\s)language-openui(\s|$)/.test(code?.className ?? ''); }

function distance(entry) {
  const box = entry.host.getBoundingClientRect(), middle = (globalThis.innerHeight || 0) / 2;
  return Math.abs((box.top + box.bottom) / 2 - middle);
}
// A parked block only returns when there is room, or when a block FARTHER from the middle can give way. Otherwise two blocks
// that are both near would push each other out again and again (mount/unmount churn).
function canShow(entry) { return live.size < MAX_LIVE_BLOCKS || [...live].some(other => distance(other) > distance(entry)); }
function park(entry) {
  entry.handle?.unmount(); entry.handle = undefined; live.delete(entry);
  entry.host.replaceChildren(entry.fallback()); entry.host.dataset.openui = 'parked';
  if (typeof IntersectionObserver === 'function' && entry.show) {
    watcher ??= new IntersectionObserver(items => { for (const item of items) if (item.isIntersecting) { const found = [...parked].find(e => e.host === item.target); if (found && canShow(found)) found.show(); } }, { rootMargin: '300px 0px' });
    parked.add(entry); watcher.observe(entry.host);
  }
}
function release(entry) { parked.delete(entry); watcher?.unobserve(entry.host); }
function sweep() {
  for (const entry of [...live]) if (!entry.host.isConnected) { entry.handle?.unmount(); live.delete(entry); }
  for (const entry of [...parked]) if (!entry.host.isConnected) { parked.delete(entry); watcher?.unobserve(entry.host); }
  // The history is virtualized, but never let blocks pile up even if rows stay attached. The block that goes is the one
  // FARTHEST from the middle of the screen - never one the operator is looking at - and it comes back when it is near again.
  while (live.size > MAX_LIVE_BLOCKS) { const victim = [...live].reduce((far, entry) => distance(entry) > distance(far) ? entry : far); park(victim); }
}

/** Replaces the `<pre>` by a host showing the live block; returns the host. */
export function mountOpenUIBlock(pre, source, { load = loadDashboard, loadMode = loadDashboardToolMode, showCode, connect = connectDashboardTools, confirm = async () => false, audit } = {}) {
  const host = document.createElement('div');
  host.className = 'openui-block'; host.dataset.openui = 'loading';
  // The visible stand-in is the ordinary code block (the caller renders it into `host`).
  const fallback = () => { const holder = document.createElement('div'); showCode?.(holder, source); return holder; };
  pre.replaceWith(host);
  showCode?.(host, source);
  const entry = { host, fallback, handle: undefined };
  const context = getDashboardContext();
  // `off` never even asks the agent which tools it has.
  Promise.all([load(), loadMode().then(async mode => ({ mode, link: mode === 'off' ? { tools: [], call: async () => { throw new Error('tools are off'); } } : await connect(context ?? {}) }))]).then(([bundle, { mode, link }]) => {
    if (!host.isConnected) return;
    const show = () => {
      if (!host.isConnected || entry.handle) return;
      // No room and nothing farther away to give way: stay code until this block is nearer (never mount just to release at once).
      if (!canShow(entry)) { if (!parked.has(entry)) park(entry); return; }
      release(entry);
      const stand = [...host.childNodes];
      host.replaceChildren(); host.dataset.openui = 'live';
      // A task button opens a NEW chat: that is a write, so strict mode shows the complete task and asks first; `off` has no buttons.
      const startChat = context?.startChat && mode !== 'off' ? async task => { if (mode === 'strict' && !(await confirm({ tool: 'Start a new chat with this task', args: { task: task.prompt } }))) return false; return context.startChat(task); } : undefined;
      try { entry.handle = bundle.mountDashboard(host, { source, mode, startChat, tools: link.tools, call: link.call, confirm, audit,
        onError: errors => { host.dataset.openuiErrors = String(errors?.length ?? 0); } }); }
      catch (error) { host.replaceChildren(...stand); throw error; }
      live.add(entry); sweep();
    };
    entry.show = show; sweep(); show();
  }).catch(() => { host.dataset.openui = 'failed'; });
  return host;
}
export function liveBlockCount() { return live.size; }
// Roots of blocks whose message left the page are released at once, not at the next mount.
if (typeof MutationObserver === 'function') {
  let scheduled = false;
  new MutationObserver(() => { if (scheduled) return; scheduled = true; queueMicrotask(() => { scheduled = false; sweep(); }); }).observe(document.documentElement, { childList: true, subtree: true });
}
