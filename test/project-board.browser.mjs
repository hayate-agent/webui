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
      body: js ? await readFile('dist/public/project-board.js') : '<!doctype html><body></body>',
    });
  });
  await page.exposeFunction('request', (path, data) =>
    path.endsWith('status')
      ? { agents, connection: service.connection }
      : service.tool({ kind: 'operator' }, path.split('/').pop(), data),
  );
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    const { openProjectBoard } = await import('/project-board.js');
    openProjectBoard({ request: async (path) => {
      if (path.endsWith('status')) return { agents: [] };
      if (path.endsWith('list_projects')) return { ok: true, projects: [] };
      throw Error('Unexpected request without a project');
    } });
  });
  await page.getByText('Keine Projekte verfügbar.', { exact: false }).waitFor();
  await page.getByText('Schließen', { exact: true }).click();
  await page.locator('dialog').waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const { openProjectBoard } = await import('/project-board.js');
    openProjectBoard({
      request: window.request,
      openChat: (id, params) => {
        window.chat = { id, ...params };
      },
    });
  });
  const click = (name) => page.getByText(name, { exact: true }).first().click();
  await page.getByLabel('Projektziel').fill('Ship the feature');
  await page.getByLabel('Steuerungsagent', { exact: true }).selectOption('Controller');
  await page.getByLabel('Team', { exact: true }).selectOption('Coder');
  await click('Aktivieren / Speichern');
  await click('Aufgabe anlegen');
  await page.getByLabel('Aufgabentitel').fill('Test <img>');
  await click('In Backlog');
  await page.locator('article summary').click();
  await page.getByLabel('Kommentar oder Begründung').fill('Evidence');
  await click('Kommentieren');
  await page.getByText('Details · 1', { exact: true }).click();
  await click('Verschieben');
  await page.locator('[data-lane=in_progress] article').waitFor();
  assert.equal(service.pending('Coder').length, 1);
  assert.equal(await page.locator('article img').count(), 0);
  await click('Projektchat');
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.chat.id), 'Controller');
  console.log('Project board browser flow passed');
} finally {
  await browser.close();
}
