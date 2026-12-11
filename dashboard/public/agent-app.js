// Agent apps (docs/AGENT-APPS.md): a ```hayate-app fence holds a React/TypeScript program written by the agent. It runs in a SANDBOXED
// iframe (no `allow-same-origin`: opaque origin, no access to this page, its cookies or storage) and reaches the agent's dashboard
// tools only through the messages handled here. Code the operator did not write runs only after ONE decision per agent:
// "Run once" (this app, now), "Always" or "Never" (stored per agent in this browser). That card is the only question there is.
import { connectDashboardTools } from './dashboard-bridge.js';
import { APP_LANG, APP_MARK, isAppFence, isAppSource, appSource } from './agent-app-marks.js';
export { APP_LANG, APP_MARK, isAppFence, isAppSource, appSource };
export const MAX_LIVE_APPS = 8, MAX_SOURCE = 200_000, STORE_KEY = 'hayate.agent-apps.v1';
const MIN_HEIGHT = 120, MAX_HEIGHT = 4000;

// ---- the decision, per agent ----
export function readDecisions(storage = globalThis.localStorage) {
  try { const raw = JSON.parse(storage?.getItem(STORE_KEY) ?? '{}'); return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}; } catch { return {}; }
}
export function decisionFor(agentId, storage) { const value = readDecisions(storage)[agentId]; return value === 'always' || value === 'never' ? value : undefined; }
export function decide(agentId, value, storage = globalThis.localStorage) {
  const all = readDecisions(storage);
  if (value === 'always' || value === 'never') all[agentId] = value; else delete all[agentId];
  try { storage?.setItem(STORE_KEY, JSON.stringify(all)); } catch { /* a browser without storage asks again next time */ }
}

// ---- colours of the page, handed to the frame so apps follow the selected scheme (and may ignore it) ----
const VARIABLES = ['--bg', '--panel', '--text', '--muted', '--line', '--accent', '--user', '--danger', ...Array.from({ length: 10 }, (_, i) => `--chart-${i + 1}`)];
/** Chat title for an app's task (same rule as dashboard tasks): first line, no markup, at most 72 characters. */
export function appTaskTitle(task) {
  const line = String(task).split('\n').find(part => part.trim()) ?? '';
  const plain = line.replace(/^#{1,6}\s+/, '').replace(/[`*_>]/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > 72 ? plain.slice(0, 71) + '…' : plain || 'Task';
}
export function themeMessage() {
  const body = document.body, style = getComputedStyle(body), vars = {};
  for (const name of VARIABLES) { const value = style.getPropertyValue(name).trim(); if (value) vars[name] = value; }
  const dark = body.dataset.theme ? body.dataset.theme === 'dark' : matchMedia?.('(prefers-color-scheme: dark)').matches;
  return { hayateApp: 1, type: 'theme', vars, colorScheme: dark ? 'dark' : 'light' };
}

const apps = new Set();
let listening = false;
function ensureListener() {
  if (listening) return; listening = true;
  addEventListener('message', event => { for (const app of [...apps]) { if (!app.host.isConnected) { app.stop(); continue; } if (event.source === app.frame?.contentWindow) app.handle(event.data); } });
  if (typeof MutationObserver === 'function') {
    const refresh = () => { const message = themeMessage(); for (const app of apps) app.frame?.contentWindow?.postMessage(message, '*'); };
    new MutationObserver(refresh).observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });
    matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', refresh);
    new MutationObserver(() => { for (const app of [...apps]) if (!app.host.isConnected) app.stop(); }).observe(document.documentElement, { childList: true, subtree: true });
  }
}

const element = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };

/** Replaces the `<pre>` by the app host; returns it. `showCode(host, source)` draws the program as code (stand-in and "show code"). */
export function mountAgentApp(pre, source, { showCode, context, connect = connectDashboardTools, storage } = {}) {
  const host = element('div', 'agent-app'); host.dataset.agentApp = 'ask';
  pre.replaceWith(host);
  const agentId = context?.agentId ?? 'unknown';
  const code = () => { const holder = element('div', 'agent-app-code'); showCode?.(holder, source); return holder; };
  const app = { host, frame: undefined, handle() {}, stop() { apps.delete(app); } };

  const card = (text, buttons, extra) => {
    const box = element('div', 'agent-app-card'); box.append(element('p', 'agent-app-card-text', text));
    const row = element('div', 'agent-app-card-actions');
    for (const [label, action, primary] of buttons) { const button = element('button', primary ? 'agent-app-primary' : undefined, label); button.type = 'button'; button.onclick = action; row.append(button); }
    box.append(row); host.replaceChildren(box); if (extra) host.append(extra);
  };
  const ask = () => {
    host.dataset.agentApp = 'ask';
    card('This agent wrote a small app. It runs in your browser in an isolated frame: it cannot see this page or your session, only the tools of this agent.',
      [['Run once', () => run(), true], ['Always for this agent', () => { decide(agentId, 'always', storage); run(); }], ['Never', () => { decide(agentId, 'never', storage); refused(); }]], code());
  };
  const refused = () => {
    host.dataset.agentApp = 'refused';
    card('Apps of this agent are switched off. The program is shown as code.', [['Allow apps…', () => { decide(agentId, undefined, storage); ask(); }]], code());
  };
  const failed = message => {
    host.dataset.agentApp = 'error';
    const box = element('div', 'agent-app-error'); box.setAttribute('role', 'alert'); box.textContent = `The app could not run: ${message}`;
    host.replaceChildren(box, code());
  };

  async function run() {
    if (source.length > MAX_SOURCE) return failed('the program is too large');
    if (apps.size >= MAX_LIVE_APPS) return failed(`at most ${MAX_LIVE_APPS} apps run at once; close one above or scroll it out of the page`);
    host.dataset.agentApp = 'loading'; host.replaceChildren(element('p', 'agent-app-loading', 'Starting app…'));
    let link = { tools: [], call: async () => { throw new Error('this app has no agent'); } };
    try { link = await connect(context ?? {}); } catch { /* an app without tools still draws */ }
    if (!host.isConnected) return;
    const frame = document.createElement('iframe');
    frame.className = 'agent-app-frame'; frame.title = 'Agent app';
    frame.setAttribute('sandbox', 'allow-scripts allow-forms'); frame.setAttribute('referrerpolicy', 'no-referrer'); frame.setAttribute('loading', 'eager');
    frame.src = '/app-sandbox.html';
    app.frame = frame;
    const post = message => frame.contentWindow?.postMessage({ hayateApp: 1, ...message }, '*');
    app.handle = data => {
      if (!data || data.hayateApp !== 1) return;
      if (data.type === 'ready') { post({ ...themeMessage(), type: 'init', source, tools: link.tools }); }
      else if (data.type === 'running') { host.dataset.agentApp = 'live'; }
      else if (data.type === 'height' && Number.isFinite(data.value)) { frame.style.height = `${Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(data.value) + 4))}px`; }
      else if (data.type === 'error') { host.dataset.appError = String(data.message ?? '').slice(0, 500); if (host.dataset.agentApp !== 'live') failed(String(data.message ?? 'error').slice(0, 500)); }
      else if (data.type === 'call' && Number.isSafeInteger(data.id)) {
        Promise.resolve().then(() => link.call(String(data.tool), data.args && typeof data.args === 'object' ? data.args : {}))
          .then(value => post({ type: 'result', id: data.id, ok: true, value: value === undefined ? null : value }), error => post({ type: 'result', id: data.id, ok: false, error: String(error?.message ?? error).slice(0, 500) }));
      }
      // The page functions take { prompt, title } (a new chat) and a plain text (a message into this chat).
      else if (data.type === 'start-chat' && typeof data.task === 'string' && data.task.trim() && typeof context?.startChat === 'function') { const prompt = data.task.trim().slice(0, 8000); Promise.resolve(context.startChat({ prompt, title: appTaskTitle(prompt) })).catch(() => {}); }
      else if (data.type === 'send-message' && typeof data.text === 'string' && data.text.trim() && typeof context?.sendMessage === 'function') { Promise.resolve(context.sendMessage(data.text.trim().slice(0, 8000))).catch(() => {}); }
    };
    apps.add(app); ensureListener();
    host.replaceChildren(frame);
    host.dataset.agentApp = 'starting';
  }

  const decision = decisionFor(agentId, storage);
  if (decision === 'always') void run(); else if (decision === 'never') refused(); else ask();
  return host;
}
export function liveAppCount() { return apps.size; }
