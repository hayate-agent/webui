import { backgroundJobCommand } from './background-job-command.js';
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
    const editor=field(opts.streamId?`Nachricht an ${opts.name}`:'Feedback an die Projektsteuerung',drafts.get(key)??'','textarea');
    const send=el('button','Senden','pb-primary'),status=el('small','Verbinde …');send.disabled=true;
    const subject=el('small',context?.title??opts.title);
    const older=el('button','Ältere Nachrichten');older.hidden=true;
    pane.replaceChildren(header,subject,older,messages,status,...(opts.readOnly?[]:[editor,send]));pane.hidden=false;
    let streamId;
    try{streamId=opts.streamId??await openChat(id,opts);if(!streamId)throw Error('Chat nicht verfügbar');}
    catch(e){status.textContent=e.message;active=null;return;}
    if(current!==generation)return;
    let loading=false, last='',before,answer,answerMessage,answerStatus='';
    const confirmAnswer=async()=>{
      if(!answerMessage)return;
      const message=answerMessage;
      const result=await peer(id,'messages',{action:'submission-status',streamId,id:message,answerReceipt:true}).catch(()=>null);
      if(current!==generation || message!==answerMessage)return;
      const phase=new Map([['ready','Antwort gespeichert'],['running','Worker aktiv'],['completed','Worker beendet'],
        ['paused','Worker pausiert'],['blocked','Worker blockiert'],['cancelled','Worker abgebrochen']]).get(result?.answerPhase);
      if(result?.status==='accepted' && phase){
        answerStatus='Antwort vom Host angenommen · '+phase;
        answerMessage=undefined;
      }
    };const history=new Map();
    const selectQuestion=m=>{
      answer=m;
      subject.textContent=m?'Antwort auf: '+m.text.slice(0,110):context?.title??opts.title;
      send.textContent=m?'Rückfrage beantworten':'Senden';
      editor.focus();
    };
    const paint=()=>{
      messages.replaceChildren(...[...history.values()].filter(m=>['user','assistant'].includes(m.role)&&m.text).map(m=>{
        const item=el('p',undefined,'pb-'+m.role);item.append(el('strong',m.role==='user'?'Du':opts.name),document.createTextNode(m.text));
        if(opts.checkQuestion && !opts.readOnly && m.role==='assistant' && m.jobQuestion &&
            [m.jobQuestion.jobId,m.jobQuestion.questionId].every(v=>typeof v==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v))){
          const choose=el('button',answer===m?'Antwort abbrechen':'Auf Rückfrage antworten');
          choose.onclick=()=>{if(!send.disabled){selectQuestion(answer===m?undefined:m);paint();}};
          item.append(choose);
        }
        return item;
      }));
      older.hidden=!before;
    };
    older.onclick=async()=>{
      if(!before||loading)return;loading=true;
      try{const page=await peer(id,'messages',{action:'read',streamId,before});if(current!==generation)return;
        const height=messages.scrollHeight, existing=[...history];history.clear();
        for(const m of page.messages??[])history.set(m.id,m);
        for(const [k,m] of existing)history.set(k,m);
        before=page.before;paint();messages.scrollTop+=messages.scrollHeight-height;
      }catch(e){status.textContent=e.message;}finally{loading=false;}
    };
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
          if(!last)before=snap.before;
          for(const m of rows)history.set(m.id,m);
          paint();
          if(follow)messages.scrollTop=messages.scrollHeight;last=signature;
        }
        await confirmAnswer();
        status.textContent=answerStatus || (snap.busy?'In Bearbeitung …':rows.length?'':'Noch keine Nachrichten');
      }catch(e){status.textContent=e.message;}finally{loading=false;}
    };
    send.disabled=!!opts.readOnly;editor.focus();
    send.onclick=async()=>{
      if(send.disabled||!editor.value.trim()||current!==generation)return;
      const selected=answer;
      if(selected && editor.value.trim().length>8000){status.textContent='Antwort zu lang (maximal 8000 Zeichen).';return;}
      const text=selected?backgroundJobCommand('answer',{jobId:selected.jobQuestion.jobId,questionId:selected.jobQuestion.questionId,value:editor.value}):`Projekt ${opts.project}\nZiel: ${opts.goal}\n${context?`Karte: ${context.id} · ${context.title}\n`:''}Feedback: ${editor.value.trim()}`;
      if(attempt?.text!==text||attempt.streamId!==streamId)attempt={id:crypto.randomUUID(),text,streamId};
      const payload=attempt;send.disabled=true;editor.disabled=true;
      try{
        if(selected){
          if(!(await opts.checkQuestion()))throw Error('Auftrag geändert. Projekt neu öffnen.');
          if(current!==generation)return;
        }
        const receipt=await peer(id,'messages',{action:'send',...payload}).catch(()=>null);
        if(receipt?.accepted!==true && !['handled','queued','steered'].includes(receipt?.disposition)){
          const known=await peer(id,'messages',{action:'submission-status',streamId,id:payload.id});
          if(known?.status!=='accepted')throw Error('Zustellung nicht bestätigt');
        }
        if(current!==generation)return;
        editor.value='';drafts.delete(key);attempt=null;
        if(selected){
          answerMessage=payload.id;answerStatus='Nachricht zugestellt · Annahme der Antwort durch den Host nicht bestätigt';
          selectQuestion();opts.checkQuestion=undefined;paint();
        }else{answerMessage=undefined;answerStatus='';}
        await read();
      } catch(e){status.textContent=e.message;}finally{send.disabled=false;editor.disabled=false;editor.focus();}
    };
    editor.onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();send.click();}};
    await read();if(current===generation)timer=setInterval(read,5000);
  }
  return {pane,open,close};
}
