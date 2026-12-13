import { openWorkspaceDialog } from './ui/dialog.jsx';
import { DUE_ROUTE, MODES, PERMISSIONS, dueError, duePatch, fromList } from './work-items-due-model.js';

// Operator form for due-task dispatch of the Work Items plugin: when tasks that are due and assigned to this
// agent are handed to it, and which task authors may make it act. Same validated write path as /work-items-due.
//
// The plugin runs on the AGENT. A dashboard that has it itself (local agent) is used directly; the shared dashboard has no
// agent runtime, so there the settings are read and written on the chosen agent through the agent link (`agents` = those
// that offer `work-items-due-v1`, `peer` = the dashboard's agent request).
export function openDueSettings({ request, notice = () => {}, agents = [], peer }) {
  return openWorkspaceDialog('Fällige Aufgaben / Due tasks', root => {
    const loading = document.createElement('p'); loading.textContent = 'Lade Einstellungen…'; root.append(loading);
    const local = { get: async () => (await request(DUE_ROUTE)).settings, set: patch => request(DUE_ROUTE, patch, 'PUT') };
    const remote = id => ({
      get: async () => (await peer(id, 'messages', { action: 'work-items-due', operation: 'get' })).settings,
      set: patch => peer(id, 'messages', { action: 'work-items-due', operation: 'set', patch }),
    });
    const fail = error => { loading.hidden = false; loading.textContent = dueError(error); loading.setAttribute('role', 'alert'); };
    const load = async (io, name) => {
      loading.hidden = false; loading.removeAttribute('role'); loading.textContent = 'Lade Einstellungen…';
      let settings;
      try { settings = await io.get(); } catch (error) { fail(error); return false; }
      if (!root.open) return true;
      loading.hidden = true;
      render(settings, io, name);
      return true;
    };
    const chooseAgent = () => {
      if (agents.length === 1) { void load(remote(agents[0].id), agents[0].name); return; }
      loading.textContent = 'Dieses Dashboard hat keinen Work-Items-Dienst – das Plugin läuft auf den Agenten. Für welchen Agenten sollen die Einstellungen gelten?';
      const list = document.createElement('div'); root.append(list);
      for (const agent of agents) {
        const pick = document.createElement('button'); pick.type = 'button'; pick.textContent = agent.name ?? agent.id;
        pick.onclick = () => { list.remove(); void load(remote(agent.id), agent.name ?? agent.id); };
        list.append(pick);
      }
    };
    const render = (settings, io, agentName) => {
      const form = document.createElement('form'); root.append(form);
      if (agentName) { const who = document.createElement('p'); who.textContent = `Agent: ${agentName}`; form.append(who); }
      const add = (tag, text, parent = form) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; parent.append(e); return e; };
      const labelled = (label, control, parent = form) => { const row = add('label', label, parent); row.append(control); return control; };
      const input = (label, type, parent) => { const e = document.createElement('input'); e.type = type; return labelled(label, e, parent); };
      const area = (label, value, parent) => { const e = document.createElement('textarea'); e.rows = 3; e.value = value; return labelled(label, e, parent); };
      const select = (label, options, value, parent) => {
        const e = document.createElement('select');
        for (const [id, title] of options) { const o = document.createElement('option'); o.value = id; o.textContent = title; e.append(o); }
        e.value = value; return labelled(label, e, parent);
      };

      add('p', 'Der Agent bekommt täglich zur eingestellten Zeit die für ihn fälligen Aufgaben aller Work-Items-Verbindungen. Was er damit tun darf, bestimmt der Autor der Aufgabe: Verbotene Autoren gewinnen vor erlaubten, diese vor Gruppen, dann gilt die Standardgruppe. Autoren werden als „verbindung:autor-id“ eingetragen.');
      const enabled = input('Fällige Aufgaben abarbeiten', 'checkbox'); enabled.checked = settings.enabled === true;
      const mode = select('Darstellung', MODES, settings.mode);
      const time = input('Uhrzeit (HH:MM)', 'text'); time.value = settings.time ?? ''; time.pattern = '([01]\\d|2[0-3]):[0-5]\\d'; time.placeholder = '09:00';
      const timezone = input('Zeitzone (IANA, z. B. Europe/Berlin)', 'text'); timezone.value = settings.timezone ?? ''; timezone.placeholder = 'Server-Zeitzone';
      const poll = input('Prüfintervall in Sekunden (30–86400)', 'number'); poll.min = '30'; poll.max = '86400'; poll.step = '1'; poll.value = settings.pollSeconds ?? 300;
      const principal = input('Principal für sichtbare Chats', 'text'); principal.value = settings.principal ?? ''; principal.placeholder = 'nur bei „visible“ nötig';
      const defaultGroup = select('Autoren ohne Zuordnung', PERMISSIONS, settings.defaultGroup);
      const allow = area('Vertrauenswürdige Autoren (einer pro Zeile)', fromList(settings.allow));
      const deny = area('Gesperrte Autoren (einer pro Zeile)', fromList(settings.deny));

      add('h3', 'Gruppen');
      const groupList = add('div'); const groups = [];
      const addGroup = (group = { id: '', label: '', permission: 'notify', authors: [] }) => {
        const box = add('fieldset', undefined, groupList); add('legend', group.label || group.id || 'Neue Gruppe', box);
        const entry = {
          box,
          id: input('Kennung', 'text', box), label: input('Name', 'text', box),
          permission: select('Berechtigung', PERMISSIONS, group.permission, box), authors: area('Autoren (einer pro Zeile)', fromList(group.authors), box),
        };
        entry.id.value = group.id ?? ''; entry.label.value = group.label ?? '';
        const remove = add('button', 'Gruppe entfernen', box); remove.type = 'button';
        remove.onclick = () => { box.remove(); groups.splice(groups.indexOf(entry), 1); };
        groups.push(entry);
      };
      for (const group of settings.groups ?? []) addGroup(group);
      const addButton = add('button', 'Gruppe hinzufügen'); addButton.type = 'button'; addButton.onclick = () => addGroup();

      const error = add('p'); error.setAttribute('role', 'alert');
      const save = add('button', 'Speichern'); save.type = 'submit';
      form.onsubmit = async event => {
        event.preventDefault(); save.disabled = true; error.textContent = '';
        try {
          const patch = duePatch({
            enabled: enabled.checked, mode: mode.value, time: time.value, timezone: timezone.value, pollSeconds: poll.value,
            principal: principal.value, defaultGroup: defaultGroup.value, allow: allow.value, deny: deny.value,
            groups: groups.map(group => ({ id: group.id.value, label: group.label.value, permission: group.permission.value, authors: group.authors.value })),
          });
          await io.set(patch);
          notice(agentName ? `Einstellungen für fällige Aufgaben gespeichert (${agentName}).` : 'Einstellungen für fällige Aufgaben gespeichert.'); root.close();
        } catch (failure) { error.textContent = dueError(failure); }
        finally { save.disabled = false; }
      };
    };
    void (async () => {
      let settings;
      try { settings = await local.get(); }
      catch (error) {
        // Only "no work-items service on this dashboard" falls through to an agent; every other failure is shown as it is.
        if (error?.status === 409 && /^Install backend plugin work-items\b/.test(String(error.message ?? '')) && typeof peer === 'function' && agents.length) return chooseAgent();
        return fail(error);
      }
      if (!root.open) return;
      loading.hidden = true;
      render(settings, local);
    })();
  });
}
