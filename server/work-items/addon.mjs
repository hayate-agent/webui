// Installed operator-owned code only. No path, module or identity is selected by a request.
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';

export async function loadProjectAddon({service,directory,entry,config}) {
  if (!entry) return;
  if (!service || !isAbsolute(entry) || !isAbsolute(config || '')) throw Error('Expected absolute add-on and configuration paths');
  const {activate} = await import(pathToFileURL(entry).href);
  async function board(id,identity,action,args) {
    if (!['board.read','board.ingest','board.evidence'].includes(action)) throw Error('Unsupported add-on operation');
    const principal={kind:'agent',id:identity};
    const project=`project.${service.connection}.${Buffer.from(id).toString('base64url')}`;
    const {result}=await service.run(principal,'invoke_provider_action',{project,action,arguments:args});
    // Legacy add-ons authorize by lane alone. Hide the merge-eligible lane
    // until the controller accepted the entire independently verified set.
    if (action==='board.read' && result.cards) return {...result,cards:result.cards.map(card=>
      (card.formalReview || card.peer?.account) && (card.lane!=='done' || !card.acceptedSha || !card.reviewVerified)
        ? {...card,lane:'blocked'} : card)};
    return result;
  }
  const addon=await activate({board,directory,config});
  if (addon?.version!==1 || !['settings','webhook','stop'].every(k=>typeof addon[k]==='function')) throw Error('Unsupported project add-on');
  return addon;
}
