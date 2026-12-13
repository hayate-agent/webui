import { chromium } from 'playwright';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { createDashboard } from '../server/server.mjs';
// Single sign-on (OpenID Connect) through the WebUI frontend: the button, the provider redirect
// through the proxy, the error after a refused login, and no open redirects through the proxy.
let methods = ['password', 'oidc'], seenSite;
const backend = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/auth') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ required: true, authenticated: false, methods })); }
  if (url.pathname === '/api/auth/oidc/start') { res.writeHead(302, { location: 'https://idp.example/realms/r/auth?client_id=hayate', 'set-cookie': '__Host-hayate_oidc=b; Path=/; HttpOnly; Secure; SameSite=Lax' }); return res.end(); }
  if (url.pathname === '/api/auth/oidc/callback') { seenSite = req.headers['sec-fetch-site']; res.writeHead(302, { location: url.searchParams.get('evil') ? 'https://evil.example/' : '/?login=forbidden', 'set-cookie': 'hayate_test_session=ok; Path=/; HttpOnly; SameSite=Strict' }); return res.end(); }
  if (url.pathname === '/api/whoami') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' })); }
  if (url.pathname === '/api/other') { res.writeHead(302, { location: 'https://evil.example/' }); return res.end(); }
  res.writeHead(404); res.end('{}');
});
await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const dashboard = await createDashboard({ origin, upstream: `http://127.0.0.1:${backend.address().port}` });
const browser = await chromium.launch({ headless: true });
try {
  // Proxy: provider redirect passes from start, only same-site paths from the callback, nothing elsewhere.
  const raw = async route => { const response = await fetch(origin + route, { redirect: 'manual' }); return { status: response.status, location: response.headers.get('location') }; };
  assert.deepEqual(await raw('/api/auth/oidc/start'), { status: 302, location: 'https://idp.example/realms/r/auth?client_id=hayate' });
  const callback = async query => { const response = await fetch(origin + '/api/auth/oidc/callback' + query, { redirect: 'manual' }); return { status: response.status, location: response.headers.get('location'), text: await response.text() }; };
  const back = await callback('?state=s&code=c');
  assert.equal(back.status, 200); assert.equal(back.location, null); assert.match(back.text, /content="0;url=\/\?login=forbidden"/);
  const evil = await callback('?evil=1');
  assert.equal(evil.location, null); assert.match(evil.text, /content="0;url=\/"/, 'no navigation off-site from the callback');
  assert.equal((await raw('/api/other')).location, null, 'no redirect through any other API path');
  const crossSite = async (route, method = 'GET') => (await fetch(origin + route, { method, redirect: 'manual', headers: { 'sec-fetch-site': 'cross-site' } })).status;
  assert.equal(await crossSite('/api/auth/oidc/callback?state=s&code=c'), 200, 'the provider return passes');
  assert.equal(await crossSite('/api/auth'), 403, 'other cross-site API requests stay refused');
  assert.equal(await crossSite('/api/auth/oidc/start'), 403, 'starting a login cross-site is refused');
  assert.equal(await crossSite('/'), 403);

  const viewport = { width: 1000, height: 700 };
  const outboundPage = await browser.newPage({ viewport });
  // Requests after a redirect are not routable in Playwright; the request event still shows where the browser went.
  await outboundPage.goto(origin);
  const outboundDialog = outboundPage.locator('dialog.auth-dialog'); await outboundDialog.waitFor();
  const sso = outboundDialog.locator('button[data-sso="1"]');
  assert.equal(await sso.textContent(), 'Sign in with SSO');
  assert.equal(await outboundDialog.locator('input').count(), 2, 'password sign-in stays available');
  // The browser leaves for the provider through the WebUI's own start endpoint.
  const started = outboundPage.waitForRequest(request => request.url() === origin + '/api/auth/oidc/start' && request.isNavigationRequest());
  const redirected = outboundPage.waitForRequest(request => request.url().startsWith('https://idp.example/'), { timeout: 5000 });
  const [, providerRequest] = await Promise.all([started, redirected, sso.click()]);
  assert.equal(providerRequest.url(), 'https://idp.example/realms/r/auth?client_id=hayate', 'the browser went to the provider');
  // The fake external IdP can still navigate to a Chromium network-error page after the request is observed.
  // Use a clean page for the independent callback fixture so that navigation cannot interrupt it.
  await outboundPage.close();
  const page = await browser.newPage({ viewport });
  const dialog = page.locator('dialog.auth-dialog');

  // A real cross-site return from the provider: a page on another site navigates the browser to the
  // callback (Sec-Fetch-Site: cross-site). The proxy must pass it to the backend and follow its redirect.
  const provider = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<a id="back" href="${origin}/api/auth/oidc/callback?state=s&code=c">back</a>`); });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  try {
    seenSite = undefined;
    // Another site: localhost vs 127.0.0.1 are different sites for the browser.
    await page.goto(`http://localhost:${provider.address().port}/`);
    await page.click('#back');
    await page.waitForURL(origin + '/?login=forbidden');
    // The session cookie set by the cross-site return is stored and sent on the same-origin follow-up.
    const who = await page.evaluate(async () => (await (await fetch('/api/whoami')).json()).cookie);
    assert.match(who, /hayate_test_session=ok/);
    assert.equal(seenSite, 'cross-site', 'the browser marked the provider return as cross-site');
    await dialog.waitFor();
    await dialog.locator('[role="alert"]').filter({ hasText: 'not allowed' }).waitFor();
  } finally { provider.close(); }

  // Back from the provider with a refusal: the dialog says why and the URL is cleaned.
  await page.goto(origin + '/?login=forbidden');
  await dialog.waitFor();
  await dialog.locator('[role="alert"]').filter({ hasText: 'not allowed' }).waitFor();
  assert.equal(new URL(page.url()).search, '');

  // SSO only: no password fields.
  methods = ['oidc'];
  await page.goto(origin);
  await dialog.waitFor();
  assert.equal(await dialog.locator('input').count(), 0);
  assert.equal(await dialog.locator('button[data-sso="1"]').count(), 1);
  console.log('SSO login: button, provider redirect through the proxy, refusal message, SSO-only dialog and no open redirects passed');
} catch (error) { console.error(error); process.exitCode = 1; } finally { await browser.close(); backend.close(); await dashboard.close?.(); process.exit(process.exitCode ?? 0); }
