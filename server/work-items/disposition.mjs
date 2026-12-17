import { delivery, sameHeads, requiresVerification } from './review-policy.mjs';

// Count a waiting card once per distinct root even for diamonds. Walk each
// reachable edge at most once per card; cycles and dangling keys never unlock.
export function bottlenecks({decisions,byKey}) {
  const counts=new Map();
  for(const [id,d] of decisions){
    const seen=new Set(), pending=[...d.waits.start];
    while(pending.length){
      const key=pending.pop();
      if(seen.has(key))continue;
      seen.add(key);
      const t=byKey.get(key), next=decisions.get(t?.id);
      if(next?.waits.start.length){pending.push(...next.waits.start);continue;}
      if(!counts.has(key))counts.set(key,{key,affectedTasks:0,unlocksNext:[]});
      const row=counts.get(key);row.affectedTasks++;
      if(t && d.waits.start.length===1 && d.waits.start[0]===key) row.unlocksNext.push(id);
    }
  }
  const keys=new Map([...byKey].map(([key,t])=>[t.id,key]));
  return [...counts.values()].map(r=>({...r,unlocksNext:r.unlocksNext.map(id=>keys.get(id))}))
    .sort((a,b)=>b.unlocksNext.length-a.unlocksNext.length||b.affectedTasks-a.affectedTasks||a.key.localeCompare(b.key));
}

// Suggestions and actual assignments use the same live roster, separation of
// duties and cross-project reservations. A profile is NOT an authenticated login.
export function reviewOptions(t,cfg,workers,authorAccount,automatic=false){
  const peer=t.board.peer;
  return workers.map(w=>{
    const reason=!w.available?'unavailable':
      w.agent===cfg.controller || w.agent===t.board.implementer?'role-conflict':
      w.technicalReviewer===false || (automatic && w.technicalReviewer!==true) ||
      ((automatic||requiresVerification(t))&&!w.account) ||
      (w.account && w.account.toLowerCase()===authorAccount?.toLowerCase())?'technical-account':
      !peer?.correctionRequested && peer?.sha===t.evidence?.sha && peer?.reviewer===w.agent?'already-reported':
      w.reviewing>=w.review?'capacity':null;
    return {agent:w.agent,reason,load:w.reviewing};
  }).sort((a,b)=>a.load-b.load||a.agent.localeCompare(b.agent));
}

export function reviewWait(t,waits){
  if(t.board.peer?.pending)return 'review-running';
  if(t.board.terminal?.childHold || t.board.alert?.question)return 'hold';
  if(waits.start.length||waits.integration.length)return 'prerequisite';
  if(t.evidence?.state!=='open')return 'open-pr-required';
  if(t.board.reviewQueue && !sameHeads(t.board.reviewQueue.heads,delivery(t)))return 'head-changed';
  if(!t.board.peer?.correctionRequested && t.board.peer?.sha===t.evidence.sha && t.board.peer.verdict!=='blocked')return 'already-reviewed';
  return null;
}
