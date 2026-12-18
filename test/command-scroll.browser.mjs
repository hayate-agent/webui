import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { createDashboard } from '../server/server.mjs';
import { commandReceipt } from '../pi-adapter/history-page.mjs';

// Both connectors emit the same independent command.status stream. A terminal
// status belongs where it started, not in the live footer after later messages.
for (const agent of ['PI', 'Hayate']) {
 const t = Date.now() - 60000;
 const messages = [{ id:'before', role:'assistant', text:'Before command', at:t }];
 const commands = [{ runId:'run-1', command:'pr-and-merge', seq:1, state:'running', started:t+1000, at:t+1000 }];
 const clients = new Set(); let seq = 0;
 const push = (kind, data) => {
  if (kind === 'entry.appended') messages.push(data.message);
  if (kind === 'command.status') commands[0] = data;
  const envelope = { v:1, epoch:'scroll', session:'chat', seq:++seq, kind, data };
  for (const ws of clients) ws.send(JSON.stringify({ type:'event', agentId:'peer', envelope }));
 };
 const backend = createServer(async (req,res) => {
  const url = new URL(req.url,'http://fixture'); const json = x => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(x)); };
  if (url.pathname === '/api/auth') return json({required:false,authenticated:true});
  if (url.pathname === '/api/state') return json({agent:'Central',chats:[],backends:{workspaces:1}});
  if (url.pathname === '/api/workspace/capabilities') return json({workspaces:1,'agent-hub':1,'local-agent':false,'browser-live-v1':1,'browser-stream-v1':1});
  if (url.pathname === '/api/workspace/state') return json({agent:'Central',streams:[],projects:[],settings:{}});
  if (url.pathname === '/api/workspace/agents') return json({agents:[{id:'peer',name:agent}]});
  if (url.pathname === '/api/workspace/events') {res.writeHead(200,{'content-type':'text/event-stream'});res.write(': ready\n\n');return;}
  if (url.pathname === '/api/workspace/agents/peer/read') {
   const input=JSON.parse(url.searchParams.get('input'));
   if (url.searchParams.get('capability')==='projects') return json({projects:[]});
   if (input.action==='list') return json({streams:[{id:'chat',title:'Scroll chat',projectId:null}],features:agent==='PI'?['pi-host-v1','pi-live-v1']:[]});
   if (input.action==='changes') return json({epoch:'scroll',events:[]});
   return json({id:'chat',title:'Scroll chat',busy:true,messages,commands,stream:{epoch:'scroll',session:'chat',seq}});
  }
  if (req.method==='POST') {for await (const _ of req) {} return json({accepted:true});}
  res.writeHead(404);res.end();
 });
 const wss=new WebSocketServer({noServer:true,handleProtocols:()=> 'hayate.workspace.v1'});
 backend.on('upgrade',(req,socket,head)=>wss.handleUpgrade(req,socket,head,ws=>{clients.add(ws);ws.once('close',()=>clients.delete(ws));}));
 await new Promise(r=>backend.listen(0,'127.0.0.1',r));
 const reserve=createServer();await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const origin=`http://127.0.0.1:${port}`,dashboard=await createDashboard({origin,upstream:`http://127.0.0.1:${backend.address().port}`});
 const browser=await chromium.launch({headless:true});
 try {
  const page=await browser.newPage({viewport:{width:1000,height:600}}); const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin);await page.getByRole('button',{name:'Scroll chat',exact:true}).first().click();
  const status=page.locator('[role=status]').filter({hasText:'/pr-and-merge'});await status.waitFor();
  assert.match(await status.textContent(),/Running/);
  push('command.status',{...commands[0],seq:2,state:'completed',at:t+2000});
  await page.waitForFunction(()=>[...document.querySelectorAll('[role=status]')].some(x=>x.textContent.includes('/pr-and-merge')&&x.textContent.includes('Completed')));
  // PI's real projection is a separate visible custom-message receipt with no runId.
  if (agent === 'PI') {
   const receipt = commandReceipt({id:'496ab23e',type:'custom_message',display:true,customType:'pr-and-merge-result',timestamp:new Date(t+2500).toISOString(),content:'Final state: PASS'});
   assert.equal(receipt.runId,undefined);
   push('entry.appended',{message:receipt});
   await page.getByText('Final state: PASS',{exact:false}).first().waitFor();
  }
  for(let i=0;i<35;i++) push('entry.appended',{message:{id:`later-${i}`,role:'assistant',text:`Later message ${i}`,at:t+3000+i*1000}});
  await page.getByText('Later message 34',{exact:true}).waitFor();
  // User's undelivered submission stays visible while status is historical.
  await page.getByRole('textbox').first().fill('Pending follow-up');await page.getByRole('button',{name:/Send/}).first().click();
  await page.getByText('Pending follow-up',{exact:false}).first().waitFor();
  const bottom=await page.evaluate(()=>{const s=[...document.querySelectorAll('[role=status]')].find(x=>x.textContent.includes('/pr-and-merge'));return {present:!!s, pending:document.body.innerText.includes('Pending follow-up')};});
  assert.equal(bottom.present,false,`${agent}: old status must scroll out of virtualized viewport`);assert.equal(bottom.pending,true,`${agent}: pending receipt visible`);
  const scroller=page.locator('.workspace-content');
  await scroller.hover(); await page.mouse.wheel(0,-100000);
  await scroller.evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
  await status.waitFor();assert.equal(await status.count(),1);
  if (agent === 'PI') await page.getByText('Final state: PASS',{exact:false}).first().waitFor();
  const position=await page.evaluate(()=>{const s=[...document.querySelectorAll('[role=status]')].find(x=>x.textContent.includes('/pr-and-merge'));const before=document.querySelector('[data-message-id="before"]');const later=document.querySelector('[data-message-id="later-0"]');return {s:s?.getBoundingClientRect().top,b:before?.getBoundingClientRect().top,l:later?.getBoundingClientRect().top};});
  assert.ok(position.b<position.s && position.s<position.l,`${agent}: status chronology ${JSON.stringify(position)}`);
  assert.deepEqual(errors,[]); console.log(`${agent}: command status scroll and pending receipt passed`);
 } finally {await browser.close();await dashboard.stop?.();for(const ws of wss.clients)ws.terminate();wss.close();backend.closeAllConnections?.();backend.close();}
}
