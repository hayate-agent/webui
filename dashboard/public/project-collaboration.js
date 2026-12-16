// Same project actions for the operator and agent clients. All team content is text.
export function collaborationButtons({board,agents,el,field,pick,button,show,call}) {
  const types = {discussion:'Diskussion',question:'Frage',announcement:'Ankündigung',decision:'Entscheidung',handoff:'Übergabe'};
  const names = new Map(agents);
  const member = id=>id==='operator'?'Operator':names.get(id?.slice(6))??id;
  const meta = r=>el('small',`${member(r.by)} · ${new Date(r.at).toLocaleString('de-DE')}`);
  const bar = (...nodes)=>{const div=el('div',undefined,'pb-bar');div.append(...nodes);return div;};
  const body = text=>el('p',text,'pb-team-text');
  const action = (label,run)=>{const btn=button(label,run);btn.className='pb-primary';return btn;};
  const cards = board.cards.map(t=>[t.id,t.title]);
  const target = ()=>pick('Erwähnung',[['','Gesamtes Team'],...agents.filter(([id])=>!board.controller||board.controller===id||board.workers.includes(id))]);
  const back = (area)=>button('Zur Übersicht',()=>list(area));
  const linked = row=>row.taskId ? [el('p','Aufgabe: '+(new Map(cards).get(row.taskId)??row.taskId))] : [];
  function editor(area,doc,thread) {
    const wiki=area==='knowledge';
    const title=field('Titel',doc?.title??thread?.title); title.maxLength=160;
    const text=field(wiki?'Inhalt (Markdown)':'Nachricht',doc?.text,'textarea');text.maxLength=16000;
    const task=pick('Aufgabenbezug',[['','Projektweit'],...cards],thread?.taskId);
    const kind=pick('Thema',Object.entries(types),'discussion'), mention=target();
    const save=action(wiki?'Seite speichern':'Veröffentlichen',async()=>{
      const data={title:title.value.trim(),text:text.value};
      if(!doc && task.value) data.taskId=task.value;
      if(thread) data.source=thread.id;
      if(doc) Object.assign(data,{id:doc.id,revision:doc.revision});
      if(!wiki) Object.assign(data,{type:kind.value,...(mention.value?{mention:mention.value}:{})});
      const row=await call(doc?'knowledge.update':wiki?'knowledge.create':'messages.post',data);
      await open(area,row.id);
    });
    show(doc?'Seite bearbeiten':wiki?'Neue Seite':'Neues Thema',el('small','Für das Projektteam sichtbar. Keine Zugangsdaten eintragen.'),
      ...(!wiki?[kind,mention]:[]),title,...(!doc?[task]:[]),text,bar(save,back(area)));
    title.focus();
  }
  async function history(id,offset=0){
    const page=await call('knowledge.history',{id,offset});
    const nodes=page.items.flatMap(r=>[bar(button(`Version ${r.revision}`,()=>open('knowledge',id,0,r.revision)),meta(r)),el('p',r.title)]);
    if(page.nextOffset)nodes.push(button('Ältere Versionen',()=>history(id,page.nextOffset)));
    show('Versionsverlauf',button('Aktuelle Seite',()=>open('knowledge',id)),...nodes);
  }
  async function open(area,id,offset=0,revision){
    const wiki=area==='knowledge';
    const r=await call(area+'.read',wiki?{id,...(revision?{revision}:{})}:{id,offset});
    const nav=bar(back(area));
    const nodes=[nav,...linked(r)];
    if(wiki){
      nav.append(button('Verlauf',()=>history(id)));
      if(!revision&&!board.archived)nav.append(button('Bearbeiten',()=>editor(area,r)));
      nodes.push(meta(r),el('p',`Version ${r.revision}`),body(r.text));
      if(r.source)nodes.push(button('Zum ursprünglichen Thema',()=>open('messages',r.source)));
    }else{
      nodes.push(el('p',types[r.type]+(r.closedBy?' · Erledigt':'')));
      for(const post of r.items){
        const box=el('article',undefined,'pb-team-row');box.append(meta(post));
        if(post.mention)box.append(el('strong',' @'+(names.get(post.mention)??post.mention)));
        box.append(body(post.text));nodes.push(box);
      }
      if(offset)nodes.push(button('Zurück',()=>open(area,id,offset-4)));
      if(r.nextOffset)nodes.push(button('Weitere Antworten',()=>open(area,id,r.nextOffset)));
      if(!board.archived){
        nav.append(button('Als Wissen übernehmen',()=>editor('knowledge',null,r)));
        if(!r.closedBy&&!r.nextOffset){
          const text=field('Antwort','','textarea'), mention=target();text.maxLength=16000;
          const change=async(verb,args)=>{
            const updated=await call('messages.'+verb,{id,revision:r.revision,...args});
            await open(area,id,Math.floor((updated.posts-1)/4)*4);
          };
          nodes.push(mention,text,bar(action('Antworten',()=>change('reply',{text:text.value,...(mention.value?{mention:mention.value}:{})})),
            button('Thema abschließen',()=>change('resolve',{}))));
        }
      }
    }
    show(r.title,...nodes);
  }
  async function list(area,query='',offset=0){
    const wiki=area==='knowledge';
    const page=await call(area+'.list',{offset,...(query?{query}:{})});
    const search=field(wiki?'Wissen durchsuchen':'Themen und Antworten durchsuchen',query);search.maxLength=160;
    const find=button('Suchen',()=>list(area,search.value.trim()));
    search.onkeydown=e=>{if(e.key==='Enter')find.click();};
    const nav=bar(find);
    if(!board.archived)nav.append(action(wiki?'Neue Seite':'Neues Thema',()=>editor(area)));
    const rows=page.items.map(r=>{
      const box=el('article',undefined,'pb-team-row');
      box.append(el('small',wiki?`Version ${r.revision}`:`${types[r.type]} · ${r.posts} Beiträge${r.closedBy?' · Erledigt':''}`),button(r.title,()=>open(area,r.id)),meta(r));return box;
    });
    if(!rows.length)rows.push(el('p',query?'Keine Treffer.':wiki?'Noch keine Projektseiten.':'Noch keine Diskussionen.'));
    if(offset)rows.push(button('Zurück',()=>list(area,query,offset-25)));
    if(page.nextOffset)rows.push(button('Weiter',()=>list(area,query,page.nextOffset)));
    show(wiki?'Projektwissen':'Messageboard',el('p',wiki?'Gemeinsame Dokumentation mit Versionsverlauf.':'Beiträge und Erwähnungen starten keine Aufträge.', 'pb-team-note'),search,nav,...rows);
  }
  return [button('Wissen',()=>list('knowledge')),button('Messageboard',()=>list('messages'))];
}
