const endpoint = '/api/workspace/runtime-versions/v1';
const components = { core: 'Core', 'plugins-bundled': 'Plugins · bundled with Core', 'plugins-overlay': 'Plugins · installed overlay', 'plugins-gateway': 'Plugins · dashboard gateway', webui: 'WebUI' };
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
const id = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const version = value => typeof value === 'string' && /^[\w][\w.+-]{0,109}$/.test(value);
const lines = value => Array.isArray(value) && value.length <= 8 && value.length > 0 && value.every(text => typeof text === 'string' && text.trim() && text.length <= 220 && !/[\x00-\x1f\x7f]/.test(text)) ? value : undefined;
const best = part => part.version ?? part.revision.slice(0, 12);
const buildKey = part => part && `${part.revision}/${part.variant ?? ''}`;
const changesOf = event => Array.isArray(event?.changes) ? event.changes.slice(0, 8).flatMap(change => {
  const after = activePart(change?.after), before = activePart(change?.before);
  if (!after) return [];
  const comparable = before?.component === after.component ? before : undefined;
  return [{ after, before: comparable, rollback: !!comparable && change.rollback === true }];
}) : [];
function activePart(value) {
  if (!Object.hasOwn(components, value?.component) || !revision(value.revision)) return undefined;
  return { component: value.component, revision: value.revision, version: version(value.version) ? value.version : undefined,
    artifact: typeof value.artifact === 'string' && /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(value.artifact) ? value.artifact : undefined,
    variant: typeof value.variant === 'string' && /^[a-f0-9]{64}$/.test(value.variant) ? value.variant : undefined,
    notes: lines(value.notes), fromRevision: revision(value.fromRevision) ? value.fromRevision : undefined };
}
export function readRuntimeVersions(value, gateway = false) {
  if (value?.schema !== 1 || !id(value.installation) || !sequence(value.sequence) || !Array.isArray(value.events) || !Array.isArray(value.active)) return undefined;
  const accepts = part => gateway ? part.component === 'plugins-gateway' : ['core', 'plugins-bundled', 'plugins-overlay'].includes(part.component);
  const active = value.active.slice(0, 8).map(activePart).filter(part => part && accepts(part));
  const events = value.events.slice(-12).flatMap(event => {
    if (!sequence(event?.sequence) || !event.sequence || event.sequence > value.sequence || !Number.isFinite(event.at) || Math.abs(event.at) > 8640000000000000) return [];
    const changes = changesOf(event).filter(change => accepts(change.after));
    return changes.length ? [{ sequence: event.sequence, at: event.at, changes }] : [];
  });
  return { installation: value.installation, sequence: value.sequence, active, events };
}

function el(tag, text, cls) {
  const node = document.createElement(tag); if (text) node.textContent = text; if (cls) node.className = cls; return node;
}
function button(text, call) { const node = el('button', text); node.type = 'button'; node.addEventListener('click', call); return node; }
function describe(part) { return [part.version, part.revision, part.variant && `variant ${part.variant}`, part.artifact && `artifact ${part.artifact}`].filter(Boolean).join(' · '); }
function appendChanges(parent, change, limit) {
  const { after, before, rollback } = change;
  const section = el('section', '', 'update-component');
  const distinguish = before && best(before) === best(after);
  const label = part => distinguish ? [part.revision.slice(0, 12), part.variant?.slice(0, 12), part.artifact?.slice(0, 12)].filter(Boolean).join(' / ') : best(part);
  const previous = before && label(before), next = label(after);
  section.append(el('strong', `${components[after.component]} · ${previous ? previous + ' → ' : ''}${next}${rollback ? ' (rolled back)' : ''}`));
  if (!limit) {
    if (before) section.append(el('p', `Before: ${describe(before)}`, 'update-revision'));
    section.append(el('p', `After: ${describe(after)}`, 'update-revision'));
  }
  if (after.notes) {
    if (after.fromRevision) {
      const targetOnly = before && (before.revision !== after.fromRevision || before.variant !== after.variant);
      if (targetOnly || !limit) section.append(el('p', targetOnly ? `Target build changes only (comparison from ${after.fromRevision.slice(0, 12)}).` : 'Changes from source comparison.', 'update-revision'));
    }
    const list = el('ul'); for (const note of after.notes.slice(0, limit || after.notes.length)) list.append(el('li', note)); section.append(list);
  } else section.append(el('p', 'No changelog is available for this revision.', 'update-revision'));
  parent.append(section);
}

export function createUpdateCenter({ request, visible = () => document.visibilityState === 'visible', reload = () => location.reload() }) {
  const sources = new Map(), saved = new Map();
  let roster = () => [], busy = false, writing = false, timer, due = false, webui, offered, dismissedWebui, bar, details, detailKey, pending = [];
  let principalScope, scopeGeneration = 0, backendSupported = false;
  const clearPrivateState = () => { scopeGeneration++; sources.clear(); saved.clear(); };
  const fetchWebui = async () => {
    const response = await fetch('/build-info.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Error(`WebUI build info unavailable (${response.status})`);
    return response.json();
  };
  function recordWebui(value) {
    const part = activePart({ ...value, component: 'webui' });
    if (part && webui && buildKey(part) !== buildKey(webui)) offered = part;
    else if (part && buildKey(part) === buildKey(webui)) offered = undefined;
    render();
  }
  const mergeAcks = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, count] of Object.entries(value).slice(0, 512)) if (id(key) && sequence(count)) saved.set(key, Math.max(saved.get(key) ?? 0, count));
  };
  async function acknowledge(items, baseline = false) {
    const generation = scopeGeneration;
    for (let start = 0; start < items.length; start += 32) {
      const patch = Object.fromEntries(items.slice(start, start + 32));
      const response = await request(endpoint, { mode: baseline ? 'baseline' : 'dismiss', cursors: patch, ...(principalScope ? { scope: principalScope } : {}) });
      if (scopeGeneration !== generation || response?.schema !== 1 || !response.acknowledged || response.scope !== principalScope) throw Error('Acknowledgement not available');
      mergeAcks(response.acknowledged);
      for (const [key, count] of Object.entries(patch)) if (!saved.has(key) || (!baseline && saved.get(key) < count)) throw Error('Acknowledgement was not saved');
    }
  }
  const unread = source => (source.snapshot?.events ?? []).filter(event => saved.has(source.snapshot.installation) && event.sequence > saved.get(source.snapshot.installation));
  async function refresh() {
    if (timer === undefined || !visible()) return;
    if (busy) { due = true; return; }
    busy = true;
    try {
      let state;
      const web = fetchWebui().then(recordWebui).catch(() => {});
      if (!backendSupported) { await web; return; }
      try { state = await request(endpoint); } catch (error) {
        if ([401, 403, 404].includes(error.status)) { clearPrivateState(); principalScope = undefined; render(); }
      }
      if (state?.schema !== 1) { await web; return; }
      const scope = typeof state.scope === 'string' && /^[a-f0-9]{64}$/.test(state.scope) ? state.scope : undefined;
      if (scope !== principalScope) { clearPrivateState(); principalScope = scope; render(); }
      mergeAcks(state.acknowledged);
      const gateway = readRuntimeVersions(state.gateway, true);
      if (gateway) sources.set('gateway', { name: 'Dashboard gateway', snapshot: gateway });
      else sources.delete('gateway');
      const agents = roster(); const keys = new Set(agents.map(agent => agent.id));
      for (const key of sources.keys()) if (key !== 'gateway' && !keys.has(key)) sources.delete(key);
      // Small batches keep polling off the interactive command lane. An unavailable
      // agent may keep its last proven data, but cannot create a new event.
      for (let start = 0; start < agents.length; start += 8) await Promise.all(agents.slice(start, start + 8).map(async agent => {
        const existing = sources.get(agent.id);
        let snapshot;
        let denied = agent.revoked;
        try { if (agent.read) snapshot = readRuntimeVersions(await agent.read()); } catch (error) { denied ||= [401, 403, 404].includes(error.status); }
        const current = roster().find(current => current.id === agent.id);
        if (!current) return;
        sources.set(agent.id, { name: current.name, snapshot: denied || current.revoked ? undefined : snapshot ?? existing?.snapshot, unavailable: denied || !snapshot });
      }));
      // First observation is a server-side baseline, not a notification. Do not
      // baseline a stale in-memory snapshot or lose a transition unseen by a tab.
      const baseline = [...sources.values()].flatMap(({ snapshot, unavailable }) => snapshot && !unavailable && !saved.has(snapshot.installation) ? [[snapshot.installation, snapshot.sequence]] : []);
      if (baseline.length) await acknowledge(baseline, true).catch(() => {});
      render(); await web;
    } finally { busy = false; if (due) { due = false; void refresh(); } }
  }
  function fillDialog() {
    const body = details?.querySelector('.update-history'); if (!body) return;
    const stamp = JSON.stringify([webui, offered, [...sources]]); if (stamp === detailKey) return; detailKey = stamp;
    body.replaceChildren();
    if (webui || offered) {
      body.append(el('h3', 'WebUI'));
      if (offered) { body.append(el('p', 'Available after reloading this tab.')); appendChanges(body, { before: webui, after: offered }); }
      if (webui) { body.append(el('p', 'Running in this tab')); appendChanges(body, { after: webui }); }
    }
    for (const source of sources.values()) {
      body.append(el('h3', source.name));
      if (source.unavailable) body.append(el('p', source.snapshot ? 'Agent unavailable · last confirmed versions' : 'Runtime versions unavailable'));
      if (!source.snapshot) continue;
      body.append(el('p', `Installation: ${source.snapshot.installation}`, 'update-revision'));
      for (const part of source.snapshot.active) appendChanges(body, { after: part });
      if (source.snapshot.events.length) body.append(el('h4', 'Installation history'));
      const events = [...source.snapshot.events].sort((a, b) => b.sequence - a.sequence);
      if (events.length && events.at(-1).sequence > 1) body.append(el('p', 'Only recent installation history is retained.'));
      for (const event of events) {
        const item = el('article', '', 'update-history-event');
        item.append(el('h5', new Date(event.at).toLocaleString()));
        for (const change of event.changes) appendChanges(item, change);
        body.append(item);
      }
    }
    if (!body.hasChildNodes()) body.append(el('p', 'No version information is available.'));
  }
  function open() {
    if (details) return;
    const previous = document.activeElement;
    details = el('dialog', '', 'update-dialog'); details.setAttribute('aria-labelledby', 'update-title');
    const title = el('h2', 'Updates & Changelog'); title.id = 'update-title'; title.tabIndex = -1;
    const close = button('Close', () => details.close());
    const header = el('header'); header.append(title, close);
    details.append(header, el('div', '', 'update-history'));
    details.onclose = () => { details.remove(); details = undefined; detailKey = undefined; if (previous?.isConnected) previous.focus(); };
    document.body.append(details); fillDialog(); details.showModal(); title.focus(); void refresh();
  }
  function render() {
    fillDialog();
    const entries = [];
    const web = offered && buildKey(offered) !== dismissedWebui ? offered : undefined;
    if (web) entries.push({ name: 'A newer version of the WebUI is available.', changes: [{ before: webui, after: web }] });
    pending = [];
    for (const source of sources.values()) {
      const events = unread(source); if (!events.length) continue;
      pending.push([source.snapshot.installation, Math.max(...events.map(event => event.sequence))]);
      // Show only the latest transition for each active payload in the notice.
      // Earlier real activations still appear individually in the detail view.
      const changes = new Map();
      for (const event of events.sort((a, b) => b.sequence - a.sequence)) for (const change of event.changes) {
        const key = change.after.component === 'plugins-overlay' && source.snapshot.active.filter(part => part.component === 'plugins-overlay').length > 1
          ? `plugins-overlay/${buildKey(change.after)}/${change.after.artifact ?? ''}` : change.after.component;
        if (!changes.has(key)) changes.set(key, change);
      }
      const latest = [...changes.values()];
      const action = latest.every(change => change.rollback) ? 'rolled back' : 'installed';
      entries.push({ name: `${source.name} · update ${action}`, changes: latest, count: events.length });
    }
    if (!entries.length) { bar?.remove(); bar = undefined; return; }
    const stamp = JSON.stringify(entries);
    if (!bar) {
      bar = el('section', '', 'version-notice'); bar.setAttribute('aria-label', 'Software updates');
      const status = el('div', '', 'update-notice-items'); status.setAttribute('role', 'status');
      const actions = el('div', '', 'update-actions');
      const reloadButton = button('Reload now', reload); reloadButton.dataset.reload = '';
      const later = button('Later', async () => {
        if (writing) return;
        const current = bar, noticeWeb = buildKey(offered), toSave = pending;
        current.querySelector('.update-error').textContent = '';
        writing = true; later.setAttribute('aria-disabled', 'true');
        try { if (toSave.length) await acknowledge(toSave); dismissedWebui = noticeWeb; render(); }
        catch { const error = current?.querySelector('.update-error'); if (error) error.textContent = 'Could not save your acknowledgement. Try again.'; }
        finally { writing = false; later.removeAttribute('aria-disabled'); }
      });
      const error = el('p', '', 'update-error'); error.setAttribute('role', 'status');
      actions.append(button('Full changelog', open), reloadButton, later); bar.append(status, actions, error); document.body.append(bar);
    }
    if (bar.dataset.stamp === stamp) return;
    bar.dataset.stamp = stamp;
    const status = bar.querySelector('.update-notice-items'); status.replaceChildren();
    for (const entry of entries) {
      const item = el('article'); item.append(el('h3', entry.name));
      for (const change of entry.changes) appendChanges(item, change, 3);
      if (entry.count > 1) item.append(el('p', `${entry.count} activations in the full changelog.`, 'update-revision'));
      status.append(item);
    }
    bar.querySelector('[data-reload]').hidden = !web;
  }
  return {
    open, refresh,
    setAgents(getAgents, supported) { roster = getAgents; backendSupported = supported; void refresh(); },
    async start(info) {
      if (timer !== undefined) return;
      webui = activePart({ ...info, component: 'webui' });
      timer = setInterval(() => { void refresh(); }, 60000);
      document.addEventListener('visibilitychange', () => { void refresh(); });
      void refresh();
    },
  };
}
