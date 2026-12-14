import { stableUuid } from './work-items-central.js';

const lanes = {
  backlog: 'Backlog',
  ready: 'Bereit',
  in_progress: 'In Arbeit',
  review: 'Erstabnahme',
  blocked: 'Blockiert',
  done: 'Abgenommen',
  rejected: 'Verworfen',
};
function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function field(label, value = '', tag = 'input') {
  const n = el(tag);
  n.placeholder = label;
  n.value = value;
  n.setAttribute('aria-label', label);
  return n;
}
function pick(label, choices, value) {
  const n = field(label, '', 'select');
  for (const [id, text] of choices) n.add(new Option(text, id));
  n.value = value ?? '';
  return n;
}
function section(title, ...nodes) {
  const d = el('details');
  d.append(el('summary', title), ...nodes);
  return d;
}
export function openProjectBoard({ request, openChat }) {
  const dialog = el('dialog', undefined, 'project-board');
  dialog.setAttribute('aria-label', 'Projektsteuerung');
  const toolbar = el('div', undefined, 'pb-bar'),
    error = el('p'),
    content = el('div');
  error.setAttribute('role', 'alert');
  let busy = false,
    selected,
    status,
    projects,
    drag;
  function button(label, fn) {
    const n = el('button', label);
    n.type = 'button';
    n.onclick = () => execute(fn);
    return n;
  }
  async function execute(fn) {
    if (busy) return;
    busy = true;
    error.textContent = '';
    dialog.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (e) {
      error.textContent = e.message;
      dialog.scrollTop = 0;
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
    }
  }
  const op = async (name, args) => {
    const result = await request(`/api/work-items/v1/ops/${name}`, args);
    if (!result.ok) throw Error(result.error?.message ?? 'Work Items nicht verfügbar');
    return result;
  };
  async function load() {
    status = await request('/api/work-items/v1/status');
    projects = (await op('list_projects', {})).projects;
    if (!projects.some((p) => p.ref === selected)) selected = projects[0]?.ref;
    const picker = pick(
      'Projekt',
      projects.map((p) => [p.ref, p.title]),
      selected,
    );
    picker.onchange = () =>
      execute(async () => {
        selected = picker.value;
        content.replaceChildren();
        await render();
      });
    const newProject = field('Neuer Projektname');
    toolbar.replaceChildren(
      el('strong', 'Projekte'),
      picker,
      button('Aktualisieren', load),
      section(
        'Neues Projekt',
        newProject,
        button('Projekt anlegen', async () => {
          selected = (await op('create_project', { title: newProject.value.trim() })).project.ref;
          await load();
        }),
      ),
      button('Schließen', () => dialog.close()),
    );
    await render();
  }
  async function render() {
    if (!selected) {
      content.replaceChildren(el('p', 'Keine Projekte verfügbar. Lege über „Neues Projekt“ ein Projekt an.'));
      return;
    }
    const project = selected;
    const invoke = async (action, args) =>
      (await op('invoke_provider_action', { project, action: 'board.' + action, arguments: args })).result;
    const board = await invoke('read', {});
    const agents = status.agents.map((a) => [a.id, a.name]);
    const names = new Map(agents);
    const projectTitle = projects.find((p) => p.ref === project).title;
    const change = async (action, args) => {
      await invoke(action, { version: board.version, ...args });
      await render();
    };
    const goal = field('Projektziel', board.goal, 'textarea');
    const lead = pick('Steuerungsagent', [['', 'Steuerungsagent wählen'], ...agents], board.controller);
    const team = pick('Team', agents);
    team.multiple = true;
    for (const option of team.options) option.selected = board.workers.includes(option.value);
    const limit = field('Parallelität', board.limit);
    limit.type = 'number';
    limit.min = 1;
    limit.max = 32;
    const budget = field('Verbleibende Starts', board.budget);
    budget.type = 'number';
    budget.min = 0;
    budget.max = 10000;
    const save = (paused) =>
      change('configure', {
        goal: goal.value,
        controller: lead.value,
        workers: [...team.selectedOptions].map((o) => o.value),
        limit: Number(limit.value),
        budget: Number(budget.value),
        paused,
      });
    const settings = section(
      'Projektziel & Team',
      goal,
      lead,
      el('small', 'Implementierungsagenten (Mehrfachauswahl)'),
      team,
      el('small', 'Parallele Implementierungen'),
      limit,
      el('small', 'Verbleibende Implementierungsstarts inkl. Nacharbeit'),
      budget,
      button('Aktivieren / Speichern', () => save(false)),
      button('Dispatch pausieren', () => save(true)),
    );
    settings.open = !board.controller;
    const summary = el('div', undefined, 'pb-bar');
    summary.append(
      el('strong', `${board.cards.filter((t) => t.lane === 'done').length} / ${board.cards.length} abgenommen`),
      el('span', board.paused ? 'Pausiert' : `Aktiv · ${board.budget} Starts übrig`),
      el('span', names.get(board.controller) ?? 'Kein Controller'),
    );
    if (board.controller)
      summary.append(
        button('Projektchat', async () => {
          await openChat(board.controller, {
            title: projectTitle.slice(0, 90),
            key: await stableUuid(project, board.controller),
            project,
            goal: board.goal,
          });
          dialog.close();
        }),
      );
    const title = field('Aufgabentitel'),
      description = field('Akzeptanzkriterien', '', 'textarea');
    const brief = field(
      'Planungsauftrag',
      'Prüfe den vorhandenen Backlog, ergänze fehlende Arbeitspakete und plane ausführbare Aufgaben.',
      'textarea',
    );
    const bulk = field(
      'JSON-Plan: [{"key":"A","title":"…"},{"key":"B","after":["A"],"title":"…"}]',
      '',
      'textarea',
    );
    const actions = el('div', undefined, 'pb-bar');
    actions.append(
      section(
        'Aufgabe anlegen',
        title,
        description,
        button('In Backlog', async () => {
          await op('create_task', { project, title: title.value.trim(), description: description.value });
          await render();
        }),
      ),
    );
    if (board.controller)
      actions.append(
        section(
          'Backlog planen lassen',
          brief,
          button('Planung starten', () => change('delegate', { brief: brief.value })),
        ),
        section(
          'Stapel & Abhängigkeiten',
          el(
            'small',
            'JSON-Liste mit key, title, optional after und worker. Vorhandene Aufgaben über existing (ID) übernehmen.',
          ),
          bulk,
          button('Plan übernehmen', () => change('plan', { cards: JSON.parse(bulk.value) })),
        ),
      );
    if (board.controller) {
      const available = board.cards.filter((t) => !t.managed && t.lane === 'backlog');
      const selectedCards = pick(
        'Vorhandene Aufgaben',
        available.map((t) => [t.id, t.title]),
      );
      selectedCards.multiple = true;
      const all = button('Alle auswählen', () => {
        for (const o of selectedCards.options) o.selected = true;
      });
      const take = button('Auswahl freigeben', () =>
        change('plan', {
          cards: [...selectedCards.selectedOptions].map((o) => ({ existing: o.value, key: o.value })),
        }),
      );
      if (available.length)
        actions.append(
          section(
            `Backlog übernehmen (${available.length})`,
            el('small', 'Nur unabhängige Aufgaben direkt freigeben. Für Abhängigkeiten Planung starten.'),
            selectedCards,
            all,
            take,
          ),
        );
      actions.append(
        button('Neue Aufgabe direkt einplanen', async () => {
          if (!title.value.trim()) {
            title.closest('details').open = true;
            title.focus();
            return;
          }
          await change('plan', {
            cards: [{ key: crypto.randomUUID(), title: title.value.trim(), description: description.value }],
          });
        }),
      );
    }
    const columns = el('div', undefined, 'pb-columns');
    async function move(t, lane, note = '') {
      if (!t.managed) {
        if (lane !== 'ready') throw Error('Bestehende Aufgaben zuerst über Bereit übernehmen.');
        return change('plan', { cards: [{ existing: t.id, key: t.id }] });
      }
      return change('move', { id: t.id, lane, ...(note.trim() ? { note: note.trim() } : {}) });
    }
    for (const [lane, label] of Object.entries(lanes)) {
      const col = el('section');
      col.dataset.lane = lane;
      const cards = board.cards.filter((t) => t.lane === lane);
      col.append(el('h3', `${label} · ${cards.length}`));
      col.ondragover = (e) => e.preventDefault();
      col.ondrop = (e) => {
        e.preventDefault();
        if (drag) execute(() => move(drag, lane));
      };
      for (const t of cards) {
        const box = el('article');
        box.draggable = true;
        box.ondragstart = () => {
          drag = t;
        };
        box.ondragend = () => {
          drag = null;
        };
        const owners = t.assignees.map((a) => names.get(a.slice(6)) ?? a);
        box.append(
          el('strong', t.title),
          el('small', owners.join(', ') || (t.managed ? (names.get(t.worker) ?? 'Team') : 'Nicht gesteuert')),
        );
        if (t.after?.length)
          box.append(
            el(
              'small',
              'Wartet auf: ' + t.after.map((k) => board.cards.find((c) => c.key === k)?.title ?? k).join(', '),
            ),
          );
        if (t.acceptedBy)
          box.append(el('small', 'Abnahme: ' + (names.get(t.acceptedBy.slice(6)) ?? t.acceptedBy)));
        const note = field('Kommentar oder Begründung', '', 'textarea');
        const detail = section(
          `Details · ${t.comments.length}`,
          el('small', `ID: ${t.id} · ${t.key}`),
          el('p', t.description ?? ''),
        );
        for (const c of t.comments)
          detail.append(el('p', `${names.get(c.author.slice(6)) ?? c.author} · ${c.createdAt}\n${c.text}`));
        detail.append(
          note,
          button('Kommentieren', async () => {
            const task = `task.${status.connection}.${btoa(t.id).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_')}`;
            await op('invoke_provider_action', {
              task,
              action: 'internal.add_comment',
              arguments: { text: note.value.trim() },
            });
            await render();
          }),
        );
        if (board.controller && !t.managed && lane === 'in_progress' && owners.length === 1)
          detail.append(
            button('Laufende Aufgabe übernehmen', () =>
              change('plan', { cards: [{ existing: t.id, key: t.id }] }),
            ),
          );
        if (board.controller && (t.managed || (lane === 'backlog' && !owners.length))) {
          const choices = Object.entries(lanes).filter(
            ([dest]) =>
              dest !== lane &&
              (t.managed
                ? dest !== 'in_progress' && (dest !== 'review' || lane === 'in_progress')
                : dest === 'ready'),
          );
          const dest = pick('Verschieben nach', choices, choices[0]?.[0]);
          detail.append(
            dest,
            button('Verschieben', () => move(t, dest.value, note.value)),
          );
          if (lane === 'review')
            detail.append(
              button('Abnehmen', () => move(t, 'done', note.value)),
              button('Verwerfen', () => move(t, 'rejected', note.value)),
            );
        }
        box.append(detail);
        col.append(box);
      }
      columns.append(col);
    }
    content.replaceChildren(summary, settings, actions, columns);
  }
  dialog.append(toolbar, error, content);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  void execute(load);
}
