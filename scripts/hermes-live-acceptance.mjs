// Manual, bounded live acceptance against kalliope. Creates isolated native sessions/work.
// A temporary TLS AgentLink receiver and WebUI backend fixture run here; not production hub enrollment.
import { createServer as httpsServer } from 'node:https';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
const exec = promisify(execFile), host = 'karsten@192.168.1.50';
const sshArgs = ['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8'];
const temporary = await mkdtemp(path.join(os.tmpdir(),'hayate-live-acceptance-'));
let remote, child, browser, dashboard, backend, relay, wss, socket;
const pending = new Map(), enrollment = randomUUID(), token = randomBytes(32).toString('base64url');
let resolveSocket; const connected = new Promise(resolve => { resolveSocket = resolve; });
let createdId;
try {
 await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(temporary,'key.pem'),'-out',path.join(temporary,'cert.pem'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{timeout:15000});
 await build({entryPoints:['scripts/hermes-live-host.mjs'],bundle:true,platform:'node',format:'cjs',outfile:path.join(temporary,'host.cjs')});
 relay = httpsServer({key:await readFile(path.join(temporary,'key.pem')),cert:await readFile(path.join(temporary,'cert.pem'))});
 wss = new WebSocketServer({noServer:true,maxPayload:262144});
 relay.on('upgrade',(req,sock,head)=>{
  if(req.url!=='/api/agent-link/v1/connect'||req.headers.authorization!=='Bearer '+token||req.headers['x-hayate-agent-id']!==enrollment){sock.destroy();return;}
  wss.handleUpgrade(req,sock,head,ws=>wss.emit('connection',ws,req));
 });
 wss.on('connection',ws=>{
  socket=ws;ws.send(JSON.stringify({type:'features',features:['stream-delta-v1']}));
  ws.on('message',raw=>{const frame=JSON.parse(raw);if(frame.type==='response'){const item=pending.get(frame.id);if(item){pending.delete(frame.id);clearTimeout(item.timer);frame.ok?item.resolve(frame.result):item.reject(Error('AgentLink refused request'));}}});
  resolveSocket();
 });
 await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
 const relayPort=relay.address().port;
 remote=(await exec('ssh',[...sshArgs,host,'umask 077; mktemp -d /tmp/hayate-webui-acceptance.XXXXXX'],{timeout:15000})).stdout.trim();
 if(!/^\/tmp\/hayate-webui-acceptance\.[A-Za-z0-9]+$/.test(remote))throw Error('Unsafe remote test directory');
 await exec('scp',['-q',...sshArgs,path.join(temporary,'host.cjs'),path.join(temporary,'cert.pem'),host+':'+remote+'/'],{timeout:20000});
 const remotePort=38000+Math.floor(Math.random()*10000);
 child=spawn('ssh',[...sshArgs,'-o','ExitOnForwardFailure=yes','-R',`127.0.0.1:${remotePort}:127.0.0.1:${relayPort}`,host,
  `NODE_EXTRA_CA_CERTS=${remote}/cert.pem /opt/homebrew/bin/node ${remote}/host.cjs ${remote}/state ${remotePort} ${enrollment} ${token}`],{stdio:['pipe','pipe','pipe']});
 let diagnostic='';child.stderr.on('data',bytes=>{diagnostic+=bytes.toString();});
 await Promise.race([connected,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Live relay connection timeout')),20000);timer.unref();child.once('exit',()=>{clearTimeout(timer);reject(Error('Live host exited before relay ready'));});})]);
 const rpc=(capability,input)=>new Promise((resolve,reject)=>{
  const id=randomUUID(),timer=setTimeout(()=>{pending.delete(id);reject(Error('Live request timeout; do not replay'));},30000);
  pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({type:'request',id,capability,input}));
 });
 const created=await rpc('streams',{action:'create',idempotencyKey:randomUUID(),title:'Isolated live WebUI '+randomUUID().slice(0,8)});createdId=created.id;
 console.log(JSON.stringify({stage:'live-session-created',session_id:createdId}));
 backend=createServer(async(req,res)=>{
  res.setHeader('content-type','application/json');const out=value=>res.end(JSON.stringify(value));
  if(req.url==='/api/auth')return out({required:false,authenticated:true});
  if(req.url==='/api/state')return out({agent:'Acceptance',backends:{workspaces:1},chats:[]});
  if(req.url==='/api/preferences')return out({theme:'green',mode:'system',hidden:[],name:''});
  if(req.url==='/api/workspace/capabilities')return out({workspaces:1,'agent-hub':1,'local-agent':false,'project-creation':false});
  if(req.url==='/api/workspace/state')return out({projects:[],streams:[],settings:{}});
  if(req.url==='/api/workspace/agents')return out({agents:[{id:'kalliope-live',name:'Kalliope live test',capabilities:['projects','streams','messages','activity']}]});
  if(req.url.startsWith('/api/workspace/agents/kalliope-live/')){
   let capability,input;
   if(req.method==='GET'){const url=new URL(req.url,'http://fixture');capability=url.searchParams.get('capability');input=JSON.parse(url.searchParams.get('input'));}
   else{let raw='';for await(const chunk of req)raw+=chunk;({capability,input}=JSON.parse(raw));}
   try{return out(await rpc(capability,input));}catch{res.statusCode=409;return out({error:'Live request refused; no replay'});}
  }
  if(req.url.includes('events')){res.writeHead(200,{'content-type':'text/event-stream'});res.write(': ready\n\n');return;}
  res.statusCode=404;out({});
 });
 await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve));
 const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
 const origin=`http://127.0.0.1:${port}`;
 dashboard=await createDashboard({origin,upstream:`http://127.0.0.1:${backend.address().port}`});
 browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1400,height:900}});
 await page.goto(origin);
 // The stream was created via real AgentLink and is already selected. Open via session picker.
 await page.getByRole('button',{name:'Actions for agent Kalliope live test',exact:true}).click();
 await page.getByRole('menuitem',{name:'Select sessions…',exact:true}).click();
 const picker=page.getByRole('dialog');
 await picker.getByRole('button',{name:'Go to chat',exact:true}).click();
 await page.locator('.work-panel').waitFor({state:'visible'});
 const prompt='Isolated live Hayate WebUI acceptance. Do not read private files, send messages to people, modify files, or change configuration. Use todo_list to record two items: harmless terminal test and two mental calculations. Run terminal printf HAYATE_LIVE_OK once. Delegate exactly two tiny tasks in parallel: compute 2+3 and 3+4 mentally, no child tools, reply immediately. Mark only verified todos complete. End the parent turn when delegation requires it; do not auto-resume anything. Finish with HAYATE_LIVE_PARENT_DONE if possible.';
 const input=page.locator('textarea:visible').first();await input.fill(prompt);
 const delivered=page.waitForResponse(r=>r.url().includes('/agents/kalliope-live/request')&&r.request().postDataJSON()?.input?.action==='send');
 await input.press('Enter');await delivered;
 const deadline=Date.now()+100000;let view,board;
 while(Date.now()<deadline){
  view=await rpc('messages',{action:'read',streamId:createdId});board=await rpc('messages',{action:'work',streamId:createdId});
  if(!view.busy&&board.records.some(row=>row.source==='subagent'))break;
  await new Promise(resolve=>setTimeout(resolve,2000));
 }
 if(view?.busy){await rpc('messages',{action:'stop',streamId:createdId,controlRef:view.controlRef});throw Error('Live parent exceeded acceptance budget; exact test run stop requested');}
 assert.equal(board.records.filter(row=>row.source==='subagent').length,2);
 for(const row of board.records.filter(row=>row.source==='subagent'))await page.locator(`.work-card[data-work-id="${row.id}"]`).waitFor({timeout:15000});
 // Delayed steer must reject, not turn into a new submission.
 await assert.rejects(rpc('messages',{action:'send',streamId:createdId,id:randomUUID(),text:'late steer must never start new work',mode:'steer',controlRef:view.controlRef}));
 console.log(JSON.stringify({stage:'live-browser-result',session_id:createdId,run_id:view.controlRef,children:board.records.filter(row=>row.source==='subagent').length,todos:board.records[0].tasks.length,tool_rows:board.records.find(row=>row.id==='tools')?.tasks.length,late_steer_refused:true,scope:'real native API + real TLS AgentLink + Chromium; central backend fixture, not production enrollment'}));
 // Separate controlled run for exact-run steer/stop. No private reads, writes or background activity.
 const controls=await rpc('streams',{action:'create',idempotencyKey:randomUUID(),title:'Isolated controls '+randomUUID().slice(0,8)});
 await rpc('messages',{action:'send',streamId:controls.id,id:randomUUID(),text:'Isolated control test. Run only terminal command sleep 20 in foreground, then reply CONTROL_DONE. No other tools or background work, no files or configuration changes.'});
 let controlView;
 for(let check=0;check<12;check++){
  controlView=await rpc('messages',{action:'read',streamId:controls.id});
  const work=await rpc('messages',{action:'work',streamId:controls.id});
  if(work.records.find(row=>row.id==='tools')?.tasks.some(row=>row.label==='terminal'))break;
  if(!controlView.busy)break;
  await new Promise(resolve=>setTimeout(resolve,1000));
 }
 assert.ok(controlView.busy,'control run must still be active');
 const steer=await rpc('messages',{action:'send',streamId:controls.id,id:randomUUID(),text:'Do not execute any more tools after the current command; answer CONTROL_STEERED.',mode:'steer',controlRef:controlView.controlRef});
 assert.equal(steer.accepted,true);
 const stop=await rpc('messages',{action:'stop',streamId:controls.id,controlRef:controlView.controlRef});assert.equal(stop.stopped,true);
 for(let check=0;check<15;check++){controlView=await rpc('messages',{action:'read',streamId:controls.id});if(!controlView.busy)break;await new Promise(resolve=>setTimeout(resolve,1000));}
 assert.equal(controlView.busy,false,'cooperative stop must settle');
 console.log(JSON.stringify({stage:'live-controls-result',session_id:controls.id,run_id:controlView.controlRef,steer_accepted:true,stop_settled:true}));
 // Restart ONLY the temporary connector, never the Hermes gateway or accepted work.
 child.stdin.end('stop\n');await new Promise(resolve=>child.once('exit',resolve));socket?.terminate();
 const reconnected=new Promise(resolve=>{resolveSocket=resolve;});
 child=spawn('ssh',[...sshArgs,'-o','ExitOnForwardFailure=yes','-R',`127.0.0.1:${remotePort}:127.0.0.1:${relayPort}`,host,
  `NODE_EXTRA_CA_CERTS=${remote}/cert.pem /opt/homebrew/bin/node ${remote}/host.cjs ${remote}/state ${remotePort} ${enrollment} ${token}`],{stdio:['pipe','pipe','pipe']});
 child.stderr.on('data',()=>{});
 await Promise.race([reconnected,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Connector restoration timeout')),15000);timer.unref();})]);
 const restored=await rpc('messages',{action:'read',streamId:createdId});
 assert.equal(restored.controlRef,view.controlRef);assert.equal(restored.busy,false);
 let restoredBoard;for(let check=0;check<8;check++){restoredBoard=await rpc('messages',{action:'work',streamId:createdId});if(restoredBoard.records.filter(row=>row.source==='subagent').length===2)break;await new Promise(resolve=>setTimeout(resolve,500));}
 assert.equal(restoredBoard.records.filter(row=>row.source==='subagent').length,2);
 console.log(JSON.stringify({stage:'live-connector-restored',same_run:true,children:2,prompt_replayed:false}));
} finally {
 await browser?.close();await dashboard?.stop();if(backend){backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));}
 if(child){child.stdin.end('stop\n');await Promise.race([new Promise(resolve=>child.once('exit',resolve)),new Promise(resolve=>{const timer=setTimeout(()=>{child.kill('SIGTERM');resolve();},5000);timer.unref();})]);}
 for(const item of pending.values()){clearTimeout(item.timer);item.reject(Error('Acceptance closed'));}pending.clear();
 socket?.terminate();wss?.close();if(relay)await new Promise(resolve=>relay.close(resolve));
 if(remote)console.log(JSON.stringify({stage:'evidence-retained',remote_directory:remote,session_id:createdId}));
 await rm(temporary,{recursive:true,force:true});
}
