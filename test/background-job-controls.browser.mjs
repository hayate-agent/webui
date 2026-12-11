import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const server = createServer(async (req, res) => {
  try { const file = new URL(req.url, 'http://localhost').pathname; if (!/^\/(?:ui\/)?[a-z-]+\.js$/.test(file)) throw Error(); res.setHeader('content-type', 'text/javascript'); res.end(file === '/icon-action.js' ? 'export const iconAction = () => document.createElement("button");' : await readFile(`dashboard/public${file}`)); }
  catch { res.statusCode = 404; res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/orders-view.js`);
  await page.evaluate(async () => {
    const { renderOrders } = await import('/orders-view.js');
    const { backgroundJobCommand } = await import('/background-job-command.js');
    document.body.innerHTML = '<div id="root"></div>'; window.calls = [];
    window.draw = (orders, enabled = true) => renderOrders(document.querySelector('#root'), { orders, total: orders.length }, {
      jobStreams: [{ id: 'chat-1', title: 'Main chat' }],
      jobCommand: enabled ? (order, action, value, questionId) => { window.calls.push([order.streamId, backgroundJobCommand(action, { jobId: order.orderId, value, questionId })]); } : undefined,
      openChat() {}, refresh() {}, control() {}, confirm() {},
    });
    window.draw([]);
  });
  assert.equal(await page.getByText('No jobs to show.', { exact: true }).count(), 1);
  await page.getByLabel('Task', { exact: true }).fill('Build the report');
  await page.getByRole('button', { name: 'Start background job' }).click();
  await page.evaluate(() => window.draw([{ streamId: 'chat-1', orderId: 'job-42', backgroundJob: true, goal: 'Report', questions: [{ id: 'q-9', text: 'Proceed?' }], actions: [] }]));
  assert.equal(await page.getByText('1 job', { exact: true }).count(), 1);
  await page.getByText('Background job controls').click();
  for (const action of ['Pause', 'Resume', 'Stop']) await page.getByRole('button', { name: action, exact: true }).click();
  await page.getByLabel('Answer: Proceed?').fill('Yes, proceed');
  await page.getByRole('button', { name: 'Answer: Proceed?' }).click();
  await page.getByLabel('Steer (at checkpoint)').fill('Use the new data');
  await page.getByRole('button', { name: 'Steer (at checkpoint)' }).click();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ['chat-1', '/jobs run Build the report'], ['chat-1', '/jobs pause job-42'], ['chat-1', '/jobs resume job-42'], ['chat-1', '/jobs stop job-42'], ['chat-1', '/jobs answer job-42 q-9 Yes, proceed'], ['chat-1', '/jobs steer job-42 Use the new data'],
  ]);
  await page.evaluate(() => window.draw([], false));
  assert.equal(await page.getByRole('button', { name: 'Start background job' }).count(), 0);
  assert.equal(await page.getByText('No open orders.', { exact: true }).count(), 1);
  console.log('background job controls ok');
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
