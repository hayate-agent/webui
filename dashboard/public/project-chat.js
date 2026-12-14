// A project has one stable remote stream. Reading the stream never submits a turn.
export function projectChat({el,field,openChat,peer}) {
  const pane=el('section',undefined,'pb-chat');pane.hidden=true;
  pane.setAttribute('aria-label','Projektchat');
  let generation=0,timer,key,active,context,attempt;
  const drafts=new Map();
  const close=()=>{
    const editor=pane.querySelector('textarea');if(editor&&key)drafts.set(key,editor.value);
    generation++;clearTimeout(timer);pane.hidden=true;pane.replaceChildren();active=null;
  };
  async function open(id,opts,card){
    if(active===opts.key && !card){close();return;}
    close();key=opts.key;active=key;context=card;
    const current=generation;
    const header=el('div',undefined,'pb-bar'), hide=el('button','×');hide.setAttribute('aria-label','Chat schließen');hide.onclick=close;
    header.append(el('strong',opts.name),hide);
    const messages=el('div',undefined,'pb-messages');messages.setAttribute('role','log');
    const editor=field('Feedback an die Projektsteuerung',drafts.get(key)??'','textarea');
    const send=el('button','Senden','pb-primary'),status=el('small','Verbinde …');send.disabled=true;
    const subject=el('small',context?.title??opts.title);
    pane.replaceChildren(header,subject,messages,status,editor,send);pane.hidden=false;
    let streamId;
    try{streamId=await openChat(id,opts);if(!streamId)throw Error('Chat nicht verfügbar');}
    catch(e){status.textContent=e.message;active=null;return;}
    if(current!==generation)return;
    let loading=false, last='';
    const read=async()=>{
      if(loading||current!==generation||document.hidden)return;
      loading=true;
      try{
        const snap=await peer(id,'messages',{action:'read',streamId});
        if(current!==generation)return;
        const rows=(snap.messages??[]).filter(m=>['user','assistant'].includes(m.role)&&m.text);
        const signature=JSON.stringify(rows.map(m=>[m.id,m.text]));
        if(last!==signature){
          const follow=!last||messages.scrollHeight-messages.clientHeight-messages.scrollTop<48;
          messages.replaceChildren(...rows.map(m=>{
            const item=el('p',undefined,'pb-'+m.role);item.append(el('strong',m.role==='user'?'Du':opts.name),document.createTextNode(m.text));return item;
          }));
          if(follow)messages.scrollTop=messages.scrollHeight;last=signature;
        }
        status.textContent=snap.busy?'In Bearbeitung …':rows.length?'':'Noch keine Nachrichten';
      }catch(e){status.textContent=e.message;}finally{loading=false;}
    };
    send.disabled=false;editor.focus();
    send.onclick=async()=>{
      if(send.disabled||!editor.value.trim()||current!==generation)return;
      const text=`Projekt ${opts.project}\nZiel: ${opts.goal}\n${context?`Karte: ${context.id} · ${context.title}\n`:''}Feedback: ${editor.value.trim()}`;
      if(attempt?.text!==text||attempt.streamId!==streamId)attempt={id:crypto.randomUUID(),text,streamId};
      const payload=attempt;send.disabled=true;editor.disabled=true;
      try{
        const receipt=await peer(id,'messages',{action:'send',...payload});
        if(receipt?.accepted!==true)throw Error('Zustellung nicht bestätigt');
        if(current!==generation)return;
        editor.value='';drafts.delete(key);attempt=null;await read();
      } catch(e){status.textContent=e.message;}finally{send.disabled=false;editor.disabled=false;editor.focus();}
    };
    editor.onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();send.click();}};
    await read();if(current===generation)timer=setInterval(read,5000);
  }
  return {pane,open,close};
}
