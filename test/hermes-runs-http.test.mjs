import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HermesRunsHttp } from '../hermes-adapter/runs-http.mjs';
const key='host_only_test_key_not_a_real_secret';
const run='run_'+'a'.repeat(32);
test('native HTTP credentials stay at explicit profile; redirects refused and fragmented SSE parsed',async t=>{
 let redirects=0;const server=createServer((req,res)=>{
  assert.equal(req.headers.authorization,'Bearer '+key);assert.ok(req.url.startsWith('/p/test/'));
  if(req.url.endsWith('/redirect')){res.writeHead(302,{Location:'/p/test/secret'});res.end();return;}
  if(req.url.endsWith('/secret')){redirects++;res.end('{}');return;}
  if(req.url.endsWith('/events')){
   res.writeHead(200,{'content-type':'text/event-stream'});
   const frame=JSON.stringify({run_id:run,event:'run.completed',seq:0,output:'Äpfel'});
   const data=Buffer.from('data: '+frame+'\n\n');const cut=data.indexOf(Buffer.from('Ä'))+1;
   res.write(data.subarray(0,cut));setImmediate(()=>res.end(data.subarray(cut)));return;
  }
  res.end('{"features":{}}');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const api=new HermesRunsHttp({url:`http://127.0.0.1:${server.address().port}/p/test`,key});
 t.after(async()=>{await api.stop();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 await assert.rejects(api.json('GET','/api/redirect'),error=>error.status===302);assert.equal(redirects,0);
 const events=[];await api.events(run,event=>events.push(event));assert.equal(events[0].output,'Äpfel');
 assert.throws(()=>new HermesRunsHttp({url:'http://192.168.1.50:8642/p/test',key}));
 await assert.rejects(api.json('GET','/api/../secret'));
});
