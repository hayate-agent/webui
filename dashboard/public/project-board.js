import { inspectRuns, recoverOrder } from './project-runs.js';
import { collaborationButtons } from './project-collaboration.js';
import { projectChat } from './project-chat.js';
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

export function openProjectBoard({ request, openChat, peer, setDecisionCount=()=>{}, loadAssignments=async()=>[] }) {
  const dialog = el('dialog', undefined, 'project-board');
  dialog.setAttribute('aria-label', 'Projektsteuerung');
  const toolbar = el('div', undefined, 'pb-bar'),
    error = el('p'),
    content = el('div');
  const chat=projectChat({el,field,openChat,peer});
  const layout=el('div',undefined,'pb-layout');layout.append(content,chat.pane);
  error.setAttribute('role', 'alert');
  toolbar.classList.add('pb-top'); content.className='pb-main';
  const drawer=el('dialog',undefined,'pb-drawer');
  const drawerError=el('p');drawerError.setAttribute('role','alert');
  let filter='', owner='', opened, activeProject, assignments=[];
  function show(title,...nodes){
    const close=iconClose('Details schließen',()=>drawer.close());
    const head=el('div',undefined,'pb-bar');head.append(close,el('h2',title));
    drawer.setAttribute('aria-label',title);drawerError.textContent='';
    drawer.replaceChildren(head,drawerError,...nodes);if(!drawer.open)drawer.showModal();drawer.scrollTop=0;
  }
  function section(title,...nodes){return button(title,()=>show(title,...nodes));}
  drawer.onclose=()=>{opened=undefined;};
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
  function iconClose(label,fn){const n=button('×',fn);n.className='pb-dismiss';n.title=label;n.setAttribute('aria-label',label);return n;}
  async function execute(fn) {
    if (busy) return;
    busy = true;
    error.textContent = '';
    dialog.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (e) {
      (drawer.open?drawerError:error).textContent = e.message;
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
    const decisions=status.decisions??[];
    setDecisionCount(decisions.length);
    assignments=await loadAssignments().catch(()=>[]);
    projects = (await op('list_projects', {})).projects;
    if (!projects.some((p) => p.ref === selected)) selected = projects[0]?.ref;
    const picker = pick(
      'Projekt',
      projects.map((p) => [p.ref, p.title]),
      selected,
    );
    picker.onchange = () =>
      execute(async () => {
        chat.close();selected = picker.value; filter=''; owner=''; opened=undefined;
        content.replaceChildren();
        await render();
      });
    const newProject = field('Neuer Projektname');
    toolbar.replaceChildren(
      el('strong', 'Projekte'),
      picker,
      button('Aktualisieren', load),
      ...(decisions.length ? [button('Meine Entscheidungen · '+decisions.length,()=>{
        const entries=decisions.map(d=>{
          const ref='project.'+status.connection+'.'+btoa(d.project).replaceAll('=','').replaceAll('+','-').replaceAll('/','_');
          const item=el('div',undefined,'pb-entry');
          item.append(el('strong',(projects.find(p=>p.ref===ref)?.title??'Projekt')+' · '+d.title),el('p',d.question),button('Aufgabe öffnen',async()=>{
            chat.close();selected=ref;filter='';owner='';opened=d.task;
            await load();
          }));
          return item;
        });
        show('Meine Entscheidungen',...entries);
      })] : []),
      section(
        'Neues Projekt',
        newProject,
        button('Projekt anlegen', async () => {
          chat.close();selected = (await op('create_project', { title: newProject.value.trim() })).project.ref;
          await load();
        }),
      ),
      iconClose('Projektsteuerung schließen', () => dialog.close()),
    );
    await render();
  }
  async function render() {
    if (!selected) {
      content.replaceChildren(el('p', 'Keine Projekte verfügbar. Lege über „Neues Projekt“ ein Projekt an.'));
      return;
    }
    const project = selected;
    const oldScroll=activeProject===project ? [...content.querySelectorAll('[data-lane]')].map(col=>col.scrollTop) : [];
    const oldLeft=activeProject===project ? content.querySelector('.pb-columns')?.scrollLeft : 0;
    activeProject=project;
    const invoke = async (action, args) =>
      (await op('invoke_provider_action', { project, action: 'board.' + action, arguments: args })).result;
    const board = await invoke('read', {});
    for(const entry of assignments){
      const card=board.cards.find(t=>t.id===entry.task);
      if(!card)continue;
      card.sessions??=[];
      const prior=card.sessions.find(s=>s.agent===entry.agent && (s.stream===entry.stream||s.stream===entry.previous));
      if(prior && entry.previous)Object.assign(prior,{stream:entry.stream,readOnly:true,current:false});
      if(!prior)card.sessions.push({...entry,current:false});
      else if(entry.createdAt)prior.createdAt=entry.createdAt;
    }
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
    const remind=field('Statusprüfung nach Minuten',board.remindMinutes??30);remind.type='number';remind.min=0;remind.max=10080;
    const save = (paused) =>
      change('configure', {
        goal: goal.value,
        controller: lead.value,
        workers: [...team.selectedOptions].map((o) => o.value),
        limit: Number(limit.value),
        remindMinutes:Number(remind.value),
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
      el('small','Statusprüfung bei Stillstand nach Minuten · 0 = aus'),remind,
      button('Aktivieren / Speichern', () => save(false)),
      button('Dispatch pausieren', () => save(true)),
    );
    settings.className='pb-settings';
    const summary = el('div', undefined, 'pb-bar');
    summary.append(
      el('strong', `${board.cards.filter((t) => t.lane === 'done').length} / ${board.cards.length} abgenommen`),
      el('span', board.archived?'Archiviert':board.paused ? 'Pausiert' : 'Aktiv'),
      el('span', names.get(board.controller) ?? 'Kein Controller'),
    );
    const talk=async card=>{
      if(drawer.open)drawer.close();
      await chat.open(board.controller,{title:projectTitle.slice(0,90),name:names.get(board.controller)??'Steuerung',key:await stableUuid(project,board.controller),project,goal:board.goal},card);
    };
    summary.append(...collaborationButtons({board,agents,el,field,pick,button,show,
      call:async(action,args)=>(await op('invoke_provider_action',{project,action,arguments:args})).result}));
    if(!board.archived)summary.append(settings);
    if (!board.archived && status.projectAddon===1) summary.append(button('Automatisierung',async()=>{
      const {openAutomation}=await import('/project-automation.js');
      await openAutomation({project,request,show,button,el});
    }));
    if(board.controller && !board.archived)summary.append(button('Projektchat',()=>talk()));
    if(project.split('.')[2]!==btoa('default').replaceAll('=','')){
      const lifecycle=async(operation,confirm)=>{
        await invoke('lifecycle',{version:board.version,operation,...(confirm?{confirm}:{})});chat.close();drawer.close();await load();
      };
      if(board.archived){
        const confirm=field('Projektname zur Bestätigung');
        summary.append(button('Wiederherstellen',()=>lifecycle('restore')),section('Projekt löschen',el('p',`Alle lokalen Aufgaben, Kommentare, Wissensseiten und Diskussionen endgültig löschen. Externe Chats, laufende Aufträge und Repositories bleiben bestehen. Bestätige mit ${projectTitle.slice(9)}`),confirm,button('Endgültig löschen',()=>lifecycle('delete',confirm.value))));
      }else summary.append(section('Archivieren',el('p','Neue Zuweisungen pausieren. Bereits laufende Aufträge werden nicht abgebrochen.'),button('Projekt archivieren',()=>lifecycle('archive'))));
    }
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
      const create=actions.firstElementChild, openCreate=create.onclick;
      create.onclick=async()=>{await openCreate();if(drawer.contains(title))drawer.append(button('Direkt einplanen',()=>change('plan',{cards:[{key:crypto.randomUUID(),title:title.value.trim(),description:description.value}]})));};
    }
    const columns = el('div', undefined, 'pb-columns');
    const search=field('Aufgaben suchen',filter);search.type='search';
    const who=pick('Verantwortlich',[['','Alle Beteiligten'],['unassigned','Nicht zugewiesen'],...agents],owner);
    const tabs=el('div',undefined,'pb-tabs');
    const apply=()=>{
      filter=search.value;owner=who.value;
      for(const col of columns.children){
        let count=0;
        for(const box of col.querySelectorAll('article')){
          box.hidden=!box.searchText.includes(filter.trim().toLowerCase()) || Boolean(owner && !box.people.includes(owner));
          if(!box.hidden) count++;
        }
        col.querySelector('h3').textContent=`${lanes[col.dataset.lane]} · ${count}`;
        col.querySelector('.pb-empty').hidden=!!count;
      }
    };
    search.oninput=who.onchange=apply;
    actions.firstElementChild.className='pb-primary';actions.prepend(search,who);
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
      tabs.append(button(`${label} ${cards.length}`,()=>{col.scrollIntoView({block:'nearest',inline:'start'});col.scrollTop=0;}));
      col.ondragover = (e) => e.preventDefault();
      col.ondrop = (e) => {
        e.preventDefault();
        if (drag) execute(() => move(drag, lane));
      };
      for (const t of cards) {
        const box = el('article');
        box.draggable = Boolean(!board.archived && board.controller && (t.managed || lane==='backlog'));
        box.people=t.assignees.length?t.assignees.map(a=>a.slice(6)):[t.worker??'unassigned'];
        box.searchText=[t.title,t.description,t.key].join(' ').toLowerCase();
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
        if (t.source) {
          const link = el('a', 'Quelle');
          link.href = t.source;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          box.append(link);
        }
        if (t.evidence) {
          const e = t.evidence;
          const link = el('a', `PR · ${e.state} · ${e.sha.slice(0, 8)}`);
          link.href = e.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          box.append(
            link,
            el('small', `CI: ${e.ci} · Review: ${e.review} · ${e.comments} PR-Kommentare`),
            el('small', `Letzte Änderung: ${e.observedAt}`),
          );
        }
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
        const detail=el('div',undefined,'pb-detail');
        detail.append(el('small',`${label} · ${owners.join(', ')||'Team'}`),el('p',t.description??''));
        const decision=status.decisions?.find(d=>d.task===t.id && d.id===t.alert?.id);
        if(decision){
          box.append(el('small','Deine Entscheidung ist gefragt'));
          const answer=field('Deine Antwort','','textarea');
          detail.append(el('strong',decision.question),answer,button('Antwort senden',async()=>{
            if(!answer.value.trim())throw Error('Bitte gib eine Antwort ein.');
            await invoke('decision',{version:board.version,id:t.id,assignment:t.assignment,event:t.terminal.event,
              outcome:'answer',alertId:decision.id,note:answer.value.trim()});
            await load();
          }));
        }else if(t.needsOperator || t.terminal?.decision?.outcome==='investigate'){
          box.append(el('small','Klärung durch die Projektleitung'));
        }
        if(t.alert?.reason || t.terminal?.decision?.outcome==='investigate'){
          const info=el('details');
          info.append(el('summary','Technische Details'),el('p',t.alert?.reason??t.terminal.decision.note));
          detail.append(info);
        }
        const history=el('div',undefined,'pb-history');
        for (const c of [...t.comments].reverse()) {
          const entry=el('div',undefined,'pb-entry');
          const author=names.get(c.author.slice(6))??({operator:'Du',system:'System'}[c.author]??c.author);
          const transition=c.text.match(/^(\w+) → (\w+)(?:: )?/);
          entry.append(el('strong',author),el('time',new Date(c.createdAt).toLocaleString('de-DE',{dateStyle:'short',timeStyle:'short'})));
          if(transition)entry.append(el('small',`${lanes[transition[1]]??transition[1]} → ${lanes[transition[2]]??transition[2]}`));
          const text=c.text.slice(transition?.[0].length??0);
          if(/^(escalate|investigate|Follow-up)[: ]/.test(text)){
            const more=el('details');more.append(el('summary','Projektprüfung'),el('p',text));entry.append(more);
          }else if(text.length>420){const more=el('details');more.append(el('summary',text.slice(0,155)+' …'),el('p',text));entry.append(more);}else if(text)entry.append(el('p',text));
          history.append(entry);
        }
        if(t.sessions?.length){
          detail.append(el('h3','Zuweisungen & Gespräche'));
          const states={running:'arbeitet',queued:'eingeplant',question:'Rückfrage offen',paused:'pausiert',held:'angehalten',blocked:'blockiert',ended:'beendet',unknown:'nicht bestätigt'};
          if(t.executionState)detail.append(el('p','Ausführung: '+states[t.executionState]));
          const snapshot=t.executionState && t.executionState!=='unknown' && t.execution?.snapshot;
          if(snapshot?.reason)detail.append(el('p','Start gesperrt: '+snapshot.reason));
          if(snapshot?.direct?.capability)detail.append(el('p','Forgejo-Prüfung: '+snapshot.direct.capability));
          for(const session of [...t.sessions].sort((a,b)=>b.event-a.event)){
            const name=names.get(session.agent)??session.agent;
            const when=session.createdAt?new Date(session.createdAt).toLocaleString('de-DE',{dateStyle:'short',timeStyle:'short'}):`#${session.event}`;
            const conversation=button(`${name} · ${when}${session.current?' · aktuell':''}`,async()=>{
              drawer.close();
              const checkQuestion=async()=>{
                const fresh=await invoke('read',{}), live=fresh.cards.find(c=>c.id===t.id);
                return !fresh.paused&&!fresh.archived && live?.assignment===t.assignment && live?.executionState==='question' &&
                  live.sessions?.some(s=>s.current && s.agent===session.agent && s.stream===session.stream && s.event===session.event);
              };
              await chat.open(session.agent,{checkQuestion:session.current && t.executionState==='question' ? checkQuestion : undefined,key:`${project}/${t.id}/${session.agent}/${session.stream}`,project,goal:board.goal??projectTitle,name,streamId:session.stream,readOnly:board.archived||session.readOnly},t);
            });
            conversation.dataset.assignmentChat='';
            detail.append(conversation);
          }
        }
        if(board.controller&&!board.archived)detail.append(button('Feedback im Projektchat',()=>talk(t)));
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
        if (lane==='blocked' && t.managed && owners.length) detail.append(button('Zuweisung mit Begründung lösen',()=>change('release',{id:t.id,note:note.value.trim()})));
        if(board.archived)for(const n of detail.querySelectorAll('button:not([data-assignment-chat]),textarea,select'))n.remove();
        detail.append(el('h3','Verlauf · Neueste zuerst'),history,el('small',`ID: ${t.id} · ${t.key}`));
        if(t.comments.length && !t.needsOperator && !/^(escalate|investigate|Follow-up)[: ]/.test(t.comments.at(-1).text)){const latest=t.comments.at(-1);box.append(el('small',`${new Date(latest.createdAt).toLocaleDateString('de-DE')} · ${latest.text.slice(0,88)}`,'pb-latest'));}
        const inspect=()=>{
          opened=t.id;show(t.title,detail);
          if(decision && !document.hidden && !t.alert.displayedAt)
            void request('/api/work-items/v1/alerts/displayed',{task:t.id,id:decision.id}).catch(()=>{});
        };
        box.append(button(`Details · ${t.comments.length}`,inspect));
        box.onclick=e=>{if(!e.target.closest('button,a'))inspect();};
        if(opened===t.id)inspect();
        col.append(box);
      }
      col.append(el('p','Keine Aufgaben','pb-empty'));columns.append(col);
    }
    const usage = el('div');
    if (peer)
      summary.append(
        button('Verbrauch & Aufträge', async () => {
          const { runs, totals, missing } = await inspectRuns(board.cards, peer);
          usage.replaceChildren(
            el(
              'p',
              `${runs.length} Sitzungen · ${totals.input} Eingabe · ${totals.output} Ausgabe · Cache ${totals.cacheRead} gelesen / ${totals.cacheWrite} geschrieben · ${totals.cost > 0 ? totals.cost.toFixed(5)+' USD Teilbetrag' : 'Keine belastbare Kostensumme'} · ${missing} unvollständig`,
            ),
          );
          show('Verbrauch & Aufträge',usage);
          usage.append(button('Abrechnung exportieren',()=>{
            const entries=runs.map(({card,agent,streamId,bill,usage,readFailed})=>({card,agent,streamId,bill,usage,...(readFailed ? {readFailed:true} : {})}));
            const link=el('a'); link.download='projektabrechnung.json';
            link.href=URL.createObjectURL(new Blob([JSON.stringify({project,asOf:new Date().toISOString(),totals,missing,entries},null,2)],{type:'application/json'}));
            link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
          }));
          for (const run of runs) {
            const task = board.cards.find((t) => t.id === run.card);
            const line = el(
              'p',
              `${task.title} · ${names.get(run.agent) ?? run.agent} · ${run.readFailed ? 'Sitzung konnte nicht gelesen werden' : run.usage ? `${run.usage.input} in / ${run.usage.output} out · ${run.model ?? 'Modell unbekannt'} · ${run.bill.label}` : 'keine Verbrauchsdaten'}`,
            );
            for (const order of run.orders)
              line.append(
                button(`Auftrag ${order} fortsetzen`, async () => {
                  const fresh = await invoke('read', {});
                  if (
                    fresh.paused ||
                    !fresh.cards
                      .find((t) => t.id === run.card)
                      ?.sessions?.some((s) => s.current && s.stream === run.streamId && s.agent === run.agent && s.messageId === run.session.messageId && s.event === run.session.event)
                  )
                    throw Error('Zuordnung geändert oder pausiert');
                  await recoverOrder(peer, run, order);
                  await render();
                }),
              );
            usage.append(line);
          }
        }),
      );
    if(drawer.open && !opened)drawer.close();
    if(board.archived)actions.replaceChildren(search,who);
    content.replaceChildren(summary, actions, tabs, columns);apply();
    columns.scrollLeft=oldLeft??0;oldScroll.forEach((v,i)=>{columns.children[i].scrollTop=v;});
  }
  dialog.append(toolbar, error, layout, drawer);
  document.body.append(dialog);
  dialog.onclose = () => {chat.close();dialog.remove();};
  dialog.showModal();
  void execute(load);
}
