import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { memoryStorage } from '../server/work-items/storage.mjs';
import { createWorkItemsService } from '../server/work-items/service.mjs';

const service = createWorkItemsService({ storage: memoryStorage(), instanceId: 'kanban-browser' });
const agents = ['Controller', 'Coder'].map((id) => ({ id, name: id }));
service.syncAgents(agents);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('http://localhost/**', async (route) => {
    const js = route.request().url().endsWith('.js');
    await route.fulfill({
      contentType: js ? 'text/javascript' : 'text/html',
      body: js ? await readFile(route.request().url().endsWith('/project-automation.js') ? 'dist/public/project-automation.js' : 'dist/public/project-board.js') : '<!doctype html><body></body>',
    });
  });
  let saved=[];
  await page.exposeFunction('request', (path, data) =>
    path.endsWith('/alerts/displayed') ? {ok:service.alertDisplayed(data.task,data.id)} : path.endsWith('/automation') ? {bindings:[{id:'docs',provider:'feed',options:[{key:'import',label:'Importieren'}],rules:saved=data?.rules??saved,audit:[]}]} : path.endsWith('status')
      ? { agents, connection: service.connection, projectAddon:1,decisions:service.decisions() }
      : service.tool({ kind: 'operator' }, path.split('/').pop(), data),
  );
  await page.goto('http://localhost/');
  for(const name of ['style','workspace-polish','mobile']) await page.addStyleTag({path:`dist/public/${name}.css`});
  await page.evaluate(async () => {
    const { openProjectBoard } = await import('/project-board.js');
    openProjectBoard({ request: async (path) => {
      if (path.endsWith('status')) return { agents: [] };
      if (path.endsWith('list_projects')) return { ok: true, projects: [] };
      throw Error('Unexpected request without a project');
    } });
  });
  await page.getByText('Keine Projekte verfügbar.', { exact: false }).waitFor();
  await page.getByLabel('Projektsteuerung schließen').click();
  await page.locator('.project-board').waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const { openProjectBoard } = await import('/project-board.js');
    openProjectBoard({
      request: window.request,
      openChat: (id, params) => {
        window.chat = { id, ...params };return 'test-stream';
      },
      peer:async(id,cap,input)=>{if(input.action==='submission-status' && input.answerReceipt && input.id===window.sent?.id && input.streamId==='worker-1')return {status:'accepted',answerPhase:window.answerPhase};if(input.action==='send'){window.sent={...input,agent:id};return {disposition:'handled'};}return {messages:window.sent?[{role:'assistant',id:'a',text:'Antwort'}]:[{id:'old',role:'assistant',text:'Bearbeitungsverlauf',jobQuestion:{jobId:'job-1',questionId:'q-2'}}]};},
    });
  });
  const click = (name) => page.getByText(name, { exact: true }).first().click();
  await page.setViewportSize({width:375,height:720});
  await click('Messageboard'); await click('Neues Thema');
  await page.getByLabel('Titel',{exact:true}).fill('Testfrage');
  await page.getByLabel('Nachricht',{exact:true}).fill('Test <script>');
  await click('Veröffentlichen');
  await click('Test <script>');
  await page.getByLabel('Antwort',{exact:true}).fill('Geklärt'); await click('Antworten');
  await click('Geklärt'); await click('Als Wissen übernehmen');
  await page.getByLabel('Inhalt (Markdown)').fill('Erkenntnis'); await click('Seite speichern');
  await click('Bearbeiten'); await page.getByLabel('Inhalt (Markdown)').fill('Korrektur'); await click('Seite speichern');
  await click('Verlauf'); await click('Version 1'); await click('Erkenntnis');
  assert.ok(await page.locator('.pb-drawer').evaluate(n=>n.scrollWidth<=n.clientWidth));
  await page.getByLabel('Details schließen').click();
  await page.setViewportSize({width:1440,height:900});
  await click('Automatisierung');
  await page.getByLabel('Importieren').check();
  await click('Regeln speichern');
  await page.locator('.project-board:not([aria-busy])').waitFor();
  assert.deepEqual(saved,['import']);
  await page.getByLabel('Details schließen').click();
  await click('Projektziel & Team');
  await page.getByLabel('Projektziel',{exact:true}).fill('Ship the feature');
  await page.getByLabel('Steuerungsagent', { exact: true }).selectOption('Controller');
  await page.getByLabel('Team', { exact: true }).selectOption('Coder');
  await click('Aktivieren / Speichern');
  await click('Aufgabe anlegen');
  await page.getByLabel('Aufgabentitel').fill('Test <img>');
  await click('In Backlog');
  for (const [width,height] of [[1440,900],[390,844]]) {
    await page.setViewportSize({width,height});
    assert.deepEqual(await page.locator('.project-board').boundingBox(),{x:0,y:0,width,height});
  }
  await page.getByLabel('Aufgaben suchen').fill('absent');
  assert.equal(await page.locator('article:visible').count(),0);
  await page.getByLabel('Aufgaben suchen').fill('Test');
  await page.locator('article strong').click();
  await page.getByLabel('Kommentar oder Begründung').fill('Evidence');
  await click('Kommentieren');
  await page.locator('.pb-history').getByText(/Evidence/).waitFor();
  await click('Verschieben');
  await page.locator('[data-lane=in_progress] article').waitFor();
  assert.equal(service.pending('Coder').length, 1);
  assert.equal(await page.locator('article img').count(), 0);
  const assignmentEvent=service.pending('Coder')[0].id;
  service.ack(assignmentEvent,{streamId:'worker-1',messageId:'original'});
  service.supervise(new Map(),new Map([[assignmentEvent,{state:'question'}]]));
  await page.getByLabel('Details schließen').click();
  await click('Aktualisieren');
  await page.locator('[data-lane=in_progress] article strong').click();
  await page.getByRole('button',{name:/Coder · #/}).click();
  await page.getByText('Bearbeitungsverlauf',{exact:false}).first().waitFor();
  await click('Auf Rückfrage antworten');
  await page.getByLabel('Nachricht an Coder').fill('Was fehlt?');
  await click('Rückfrage beantworten');
  await page.waitForFunction(()=>window.sent?.text==='/jobs answer job-1 q-2 Was fehlt?');
  assert.equal(await page.evaluate(()=>window.sent.streamId),'worker-1');
  assert.equal(await page.evaluate(()=>window.sent.agent),'Coder');
  await page.getByText(/Annahme der Antwort durch den Host nicht bestätigt/).waitFor();
  await page.evaluate(()=>window.answerPhase='running');
  await page.getByText('Antwort vom Host angenommen · Worker aktiv').waitFor({timeout:8000});
  await page.getByLabel('Chat schließen').click();
  await page.locator('article strong').click();
  await click('Feedback im Projektchat');
  await page.getByLabel('Feedback an die Projektsteuerung').fill('Review bitte');
  await click('Senden');await page.getByText('Antwort',{exact:false}).first().waitFor();
  assert.match(await page.evaluate(()=>window.sent.text),/Karte: .*Test <img>.*\nFeedback: Review bitte/);
  await page.getByLabel('Chat schließen').click();
  assert.equal(await page.locator('article').evaluate(n=>getComputedStyle(n).cursor),'pointer');
  assert.equal(await page.getByText(/Starts übrig/).count(),0);
  await page.getByLabel('Projektsteuerung schließen').click();
  await page.locator('.project-board').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.chat.id), 'Controller');
  const [receipt]=service.inspections();
  service.supervise(new Map([[receipt.event,true]]));
  const operator={kind:'operator'};
  const project=(await service.run(operator,'list_projects',{})).projects[0].ref;
  const call=async(action,args)=>(await service.run(operator,'invoke_provider_action',{project,action:'board.'+action,arguments:args})).result;
  const board=await call('read',{}), card=board.cards.find(t=>t.terminal);
  await call('decision',{version:board.version,id:card.id,assignment:card.assignment,event:receipt.event,outcome:'escalate',category:'permission',question:'Wer darf die Testumgebung freigeben?',note:'Diagnostic event 118'});
  await page.evaluate(async()=>{const {openProjectBoard}=await import('/project-board.js');openProjectBoard({request:window.request});});
  await click('Meine Entscheidungen · 1');
  await click('Aufgabe öffnen');
  await page.getByLabel('Deine Antwort').fill('Das Betriebsteam');
  assert.equal(await page.getByText('Diagnostic event 118',{exact:true}).isVisible(),false);
  await click('Technische Details');
  await page.getByText('Diagnostic event 118',{exact:true}).waitFor();
  assert.ok((await call('read',{})).cards.find(t=>t.id===card.id).alert.displayedAt);
  await click('Antwort senden');
  await page.getByLabel('Deine Antwort').waitFor({state:'detached'});
  assert.equal(service.decisions().length,0);
  console.log('Project board browser flow passed');
} finally {
  await browser.close();
}
