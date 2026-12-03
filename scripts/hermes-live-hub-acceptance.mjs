// Manual isolated real AgentHub/AgentRelay enrollment + actual kalliope-native API test.
// Does not enroll in production or modify any daemon. Requires explicit companion Plugins path.
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';
import { mkdtemp, readFile, mkdir, rm } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const root=process.env.HAYATE_PLUGINS_SOURCE;
if(!path.isAbsolute(root??''))throw Error('Explicit companion Plugins source path required');
const {AgentRelay}=await import(pathToFileURL(path.join(root,'agent-link/websocket-relay.mjs')));
const {AgentHub}=await import(pathToFileURL(path.join(root,'agent-hub/service.mjs')));
const {LocalVault}=await import(pathToFileURL(path.join(root,'credentials/vault.mjs')));
const {Workspace}=await import(pathToFileURL(path.join(root,'workspace/service.mjs')));
const {WorkspaceHTTP}=await import(pathToFileURL(path.join(root,'dashboard-api/workspace-http.mjs')));
const exec=promisify(execFile),args=['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8'],host='karsten@192.168.1.50';
const directory=await mkdtemp(path.join(os.tmpdir(),'real-hub-hermes-'));let relay,hub,vault,child,remote,workspace,workspaceHttp,backend,dashboard,browser;
try{
 await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(directory,'key.pem'),'-out',path.join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{timeout:15000});
 const net=createServer();await new Promise(r=>net.listen(0,'127.0.0.1',r));const port=net.address().port;await new Promise(r=>net.close(r));
 // The SSH reverse listener must use this same origin port for strict Host/enrollment matching.
 const origin='https://localhost:'+port;
 await mkdir(path.join(directory,'central'),{mode:0o700});
 vault=new LocalVault(path.join(directory,'central'));await vault.open();
 hub=new AgentHub({home:path.join(directory,'central'),credentials:vault});await hub.open();
 relay=new AgentRelay({home:path.join(directory,'central'),origin,host:'127.0.0.1',port,tls:{key:await readFile(path.join(directory,'key.pem')),cert:await readFile(path.join(directory,'cert.pem'))}});await relay.open();hub.registerAdapter('hayate-wss',relay.adapter);
 const invite=await relay.invite('acceptance-operator',{name:'Actual kalliope native connector'});
 await build({entryPoints:['scripts/hermes-live-host.mjs'],bundle:true,platform:'node',format:'cjs',outfile:path.join(directory,'host.cjs')});
 remote=(await exec('ssh',[...args,host,'umask 077; mktemp -d /tmp/hayate-hub-acceptance.XXXXXX'],{timeout:15000})).stdout.trim();
 if(!/^\/tmp\/hayate-hub-acceptance\.[A-Za-z0-9]+$/.test(remote))throw Error('Invalid test directory');
 await exec('scp',['-q',...args,path.join(directory,'host.cjs'),path.join(directory,'cert.pem'),host+':'+remote+'/'],{timeout:20000});
 child=spawn('ssh',[...args,'-o','ExitOnForwardFailure=yes','-R',`127.0.0.1:${port}:127.0.0.1:${port}`,host,`NODE_EXTRA_CA_CERTS=${remote}/cert.pem /opt/homebrew/bin/node ${remote}/host.cjs ${remote}/state ${port} ${invite.code}`],{stdio:['pipe','pipe','pipe']});child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});
 let connection;
 for(let check=0;check<40;check++){connection=relay.list('acceptance-operator')[0];if(connection?.connected)break;await new Promise(r=>setTimeout(r,250));}
 assert.ok(connection?.connected,'real outbound enrollment must connect');assert.equal(connection.approved,false);assert.equal(hub.list('acceptance-operator').length,0);
 await assert.rejects(relay.accept('wrong-owner',connection.id,hub));
 const agent=await relay.accept('acceptance-operator',connection.id,hub);
 const project=await hub.request('acceptance-operator',agent.id,'projects',{action:'list'});assert.ok(project.features.includes('run-control-v1'));
 await assert.rejects(hub.request('wrong-owner',agent.id,'projects',{action:'list'}));
 const created=await hub.request('acceptance-operator',agent.id,'streams',{action:'create',idempotencyKey:randomUUID(),title:'Real hub acceptance '+randomUUID().slice(0,8)});
 // Use actual WorkspaceHTTP + Workspace for ALL workspace routes, not a shaped agent RPC fixture.
 workspace=new Workspace({home:path.join(directory,'central'),cwd:directory,executionContexts:{async bind(){}}});await workspace.open();
 const services=new Map([['workspaces',{version:1,implementation:workspace}],['agent-hub',{version:1,implementation:hub}],['agent-link-relay',{version:1,implementation:relay}],['credentials',{version:1,implementation:vault}]]);
 workspaceHttp=new WorkspaceHTTP(services,{localAgent:false});
 const json=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
 const body=async req=>{let text='';for await(const chunk of req){text+=chunk;if(text.length>262144)throw Error('Test request budget');}return JSON.parse(text||'{}');};
 backend=httpServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  try{
   if(await workspaceHttp.handle({req,res,url,body,json,principal:'acceptance-operator'}))return;
   if(url.pathname==='/api/auth')return json(res,200,{required:false,authenticated:true});
   if(url.pathname==='/api/state')return json(res,200,{agent:'Acceptance',backends:{workspaces:1},chats:[]});
   if(url.pathname==='/api/preferences')return json(res,200,{theme:'green',mode:'system',hidden:[],name:''});
   json(res,404,{});
  }catch(error){json(res,error.status??409,{error:'Central acceptance request refused'});}
 });
 await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve));
 const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));const browserPort=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
 const browserOrigin=`http://127.0.0.1:${browserPort}`;
 dashboard=await createDashboard({origin:browserOrigin,upstream:`http://127.0.0.1:${backend.address().port}`});
 browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1400,height:900}});const pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
 await page.goto(browserOrigin);
 await page.getByRole('button',{name:'Actions for agent Actual kalliope native connector',exact:true}).click();
 await page.getByRole('menuitem',{name:'Select sessions…',exact:true}).click();
 await page.getByRole('dialog').getByRole('button',{name:'Go to chat',exact:true}).click();
 await page.locator('.work-panel').waitFor({state:'visible'});
 const text='Isolated live WebUI integration test. Do not read private files, send messages to people, write files or change configuration. Use native todo_list with two items: print harmless marker and launch two calculations. Run only terminal printf HAYATE_REAL_HUB_OK once. Delegate exactly two tiny parallel tasks: compute 2+3 and 3+4 mentally, no child tools, reply immediately. Mark only verified todos complete. End your parent turn when background delegation requires it; no automatic continuation. State what really completed.';
 const input=page.locator('textarea:visible').first();await input.fill(text);
 const submitted=page.waitForRequest(request=>request.url().includes('/agents/'+agent.id+'/request')&&request.postDataJSON()?.input?.action==='send');
 const delivered=page.waitForResponse(response=>response.url().includes('/agents/'+agent.id+'/request')&&response.request().postDataJSON()?.input?.action==='send');
 await input.press('Enter');const sent=await submitted;const delivery=await delivered;assert.equal(delivery.status(),200);
 const receipt=await delivery.json();assert.equal(receipt.accepted,true);
 const duplicate=await hub.request('acceptance-operator',agent.id,'messages',sent.postDataJSON().input);assert.equal(duplicate.admissionId,receipt.admissionId);
 let view,board;
 for(let check=0;check<50;check++){
  view=await hub.request('acceptance-operator',agent.id,'messages',{action:'read',streamId:created.id});
  board=await hub.request('acceptance-operator',agent.id,'messages',{action:'work',streamId:created.id});
  if(!view.busy&&board.records.filter(row=>row.source==='subagent').length===2)break;
  await new Promise(resolve=>setTimeout(resolve,1500));
 }
 if(view.busy){await hub.request('acceptance-operator',agent.id,'messages',{action:'stop',streamId:created.id,controlRef:view.controlRef});throw Error('Real hub probe budget exceeded; exact test stop requested');}
 assert.equal(board.records.filter(row=>row.source==='subagent').length,2);
 assert.equal(board.records[0].tasks.length,2);
 for(const row of board.records.filter(row=>row.source==='subagent'))await page.locator(`.work-card[data-work-id="${row.id}"]`).waitFor({timeout:15000});
 assert.ok(view.messages.some(row=>row.role==='assistant'&&row.text.trim()));
 assert.deepEqual(pageErrors,[]);
 console.log(JSON.stringify({stage:'combined-live-browser',session_id:created.id,run_id:receipt.admissionId,children:2,todos:2,workspace_http:'actual',agent_hub:'actual',agent_relay:'actual',native_gateway:'actual',browser:'chromium'}));
 await hub.remove('acceptance-operator',agent.id);
 await assert.rejects(hub.request('acceptance-operator',agent.id,'messages',{action:'read',streamId:created.id}));
 assert.equal(relay.list('acceptance-operator')[0].revoked,true);
 console.log(JSON.stringify({stage:'real-hub-acceptance',session_id:created.id,run_id:receipt.admissionId,enrollment:true,explicit_approval:true,owner_isolation:true,duplicate_same_run:true,native_answer:true,revocation:true,browser:true,workspace_http:true,scope:'Chromium + actual WorkspaceHTTP/AgentHub/AgentRelay in temporary state + actual native kalliope API; not production registration'}));
}finally{
 await browser?.close();await dashboard?.stop();workspaceHttp?.stop();if(backend){backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));}
 if(child){child.stdin.end('stop\n');await Promise.race([new Promise(r=>child.once('exit',r)),new Promise(r=>{const t=setTimeout(()=>{child.kill('SIGTERM');r();},5000);t.unref();})]);}
 await hub?.stop();await relay?.stop();await workspace?.stop();await vault?.stop();
 if(remote)console.log(JSON.stringify({stage:'evidence-retained',remote_directory:remote}));await rm(directory,{recursive:true,force:true});
}
