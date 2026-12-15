// Lazy, provider-neutral rendering of operator-approved capabilities only.
export async function openAutomation({project,request,show,button,el}) {
  const id=atob(project.split('.')[2].replaceAll('-','+').replaceAll('_','/'));
  if(!/^[\w-]{1,80}$/.test(id))throw Error('Ungültiges Projekt');
  const endpoint=`/api/work-items/v1/projects/${id}/automation`;
  async function draw(change) {
    const {bindings}=await request(endpoint,change);
    const nodes=[];
    if(!bindings.length)nodes.push(el('p','Keine Verbindungen für dieses Projekt eingerichtet.'));
    for(const binding of bindings){
      const area=el('fieldset');area.append(el('legend',`${binding.id} · ${binding.provider}`));
      const controls=binding.options.map(({key,label})=>{
        const check=el('input');check.type='checkbox';check.checked=binding.rules.includes(key);
        const row=el('label');row.append(check,document.createTextNode(label));area.append(row,el('br'));
        return {key,check};
      });
      area.append(button('Regeln speichern',()=>draw({id:binding.id,rules:controls.filter(c=>c.check.checked).map(c=>c.key)})),
        button('Jetzt abgleichen',()=>draw({id:binding.id,refresh:true})));
      const history=el('ol');
      for(const row of binding.audit)history.append(el('li',`${new Date(row.at).toLocaleString()} · ${row.event} · ${row.outcome}`));
      area.append(history);nodes.push(area);
    }
    show('Automatisierung',...nodes,button('Status aktualisieren',()=>draw()));
  }
  await draw();
}
