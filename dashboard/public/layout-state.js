// What the operator folded away, remembered in this browser: the Agents panel, the dashboard and the chat BESIDE a dashboard (per chat), and the conversation
// list on the left (one switch). Only explicit choices are stored; a chat without a choice follows the default (everything shown on a wide
// screen). Bounded: the newest MAX_KEYS chats per map. Storage may be missing or full (private mode): the choice then lasts for this page only.
const STORAGE_KEY = 'hayate.layout.v1', MAX_KEYS = 300, MAX_KEY_LENGTH = 200;

const clean = value => {
  const out = { side: false, panel: {}, chat: {}, dash: {} };
  if (!value || typeof value !== 'object') return out;
  out.side = value.side === true;
  for (const name of ['panel', 'chat', 'dash']) {
    const map = value[name]; if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [key, flag] of Object.entries(map).slice(-MAX_KEYS)) if (key.length <= MAX_KEY_LENGTH && typeof flag === 'boolean') out[name][key] = flag;
  }
  return out;
};

export function createLayoutState(storage) {
  let data; try { data = clean(JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null')); } catch { data = clean(null); }
  const listeners = new Set();
  const save = () => { try { storage?.setItem(STORAGE_KEY, JSON.stringify(data)); } catch { /* private mode / full: kept for this page */ } for (const listener of listeners) listener(); };
  const put = (name, key, flag) => {
    if (typeof key !== 'string' || !key || key.length > MAX_KEY_LENGTH) return;
    const map = data[name]; delete map[key]; map[key] = flag;   // re-inserted: the newest choice is the last
    for (const old of Object.keys(map).slice(0, Math.max(0, Object.keys(map).length - MAX_KEYS))) delete map[old];
    save();
  };
  return {
    /** The conversation list on the left is folded away (wide screens only; narrow screens keep their drawer). */
    sideCollapsed: () => data.side,
    setSideCollapsed(flag) { data.side = flag === true; save(); },
    /** `true` / `false` = the operator's choice for this chat; `undefined` = no choice (use the default). */
    panelCollapsed: key => (typeof key === 'string' ? data.panel[key] : undefined),
    setPanelCollapsed: (key, flag) => put('panel', key, flag === true),
    /** The chat beside a dashboard is folded away so the dashboard has the whole width; default: shown. */
    chatHidden: key => typeof key === 'string' && data.chat[key] === true,
    setChatHidden(key, flag) {
      if (flag === true) return put('chat', key, true);
      if (typeof key === 'string' && key in data.chat) { delete data.chat[key]; save(); }
    },
    /** The dashboard of a chat is folded away (per chat; nothing of it stays on the screen then). `undefined` = no choice (shown). */
    dashboardCollapsed: key => (typeof key === 'string' ? data.dash[key] : undefined),
    setDashboardCollapsed: (key, flag) => put('dash', key, flag === true),
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

let shared;
/** The one state of this page (localStorage when there is one). */
export function sharedLayout() {
  if (!shared) { let storage; try { storage = globalThis.localStorage; } catch { /* blocked */ } shared = createLayoutState(storage); }
  return shared;
}
/** The key of a chat as the Agents panel names it (`agent\u0000chat`) and the dashboard names it (`agent:chat`): one key for both. */
export const layoutKey = key => typeof key === 'string' ? key.replace('\u0000', ':') : undefined;
