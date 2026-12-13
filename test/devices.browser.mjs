import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';

let revoked = false;
const backend = createServer(async (req, res) => {
  const reply = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
  if (req.url === '/api/auth') return reply({ required: true, authenticated: true, methods: ['password'] });
  if (req.url === '/api/state') return reply({ agent: 'Demo', chats: [], backends: {} });
  if (req.url === '/api/auth/devices') {
    if (req.method === 'GET') return reply({ devices: revoked ? [] : [{ device: '0123456789' }] });
    let body = ''; for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (input.action === 'pair') return reply({ code: 'a'.repeat(32) });
    revoked = input.action === 'revoke' && input.device === '0123456789'; return reply({ revoked });
  }
  res.writeHead(404); res.end();
});
backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
const temp = createServer().listen(0, '127.0.0.1'); await once(temp, 'listening');
const origin = `http://127.0.0.1:${temp.address().port}`; await new Promise(done => temp.close(done));
const gateway = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.locator('#account-menu').click();
  await page.getByText('Connected devices', { exact: true }).click();
  await page.getByText('Pair phone').click();
  await page.locator('dialog canvas').waitFor();
  assert.match(await page.locator('dialog[open]').innerText(), /a{32}/);
  await page.getByText('Revoke device 23456789').click();
  await page.getByText('Revoke device 23456789').waitFor({ state: 'detached' });
  assert.ok(revoked); console.log('Browser: QR canvas, manual code, device revocation passed');
} finally { await browser.close(); await gateway.stop(); backend.close(); }
