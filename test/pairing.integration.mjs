import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const backend = process.env.HAYATE_PLUGINS_ROOT;
if (!backend) throw Error('Set HAYATE_PLUGINS_ROOT to the Plugins checkout with device pairing');
const { tlsFixture } = await import(pathToFileURL(resolve(backend, 'dashboard-api/test/tls-fixture.mjs')));
import { connect, serverOrigin } from '../dashboard/http-client.js';

test('native transport and dashboard exchange one grant and revoke only the phone', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  for (const bad of ['http://example.org','https://foo@bar','https://bar/private']) assert.throws(() => serverOrigin(bad));
  function device() {
    let Cookie;
    return connect(f.origin, async (url, opts) => {
      assert.equal(new URL(url).origin, f.origin);
      assert.equal(opts.redirect, 'error');
      if (opts.body) { assert.equal(opts.headers.Origin, f.origin); assert.equal(opts.headers['X-Hayate-WebUI'], '1'); }
      const res = await f.call(url.slice(f.origin.length), { method: opts.method, body: opts.body && JSON.parse(opts.body), headers: { ...opts.headers, Cookie } });
      if (res.headers['set-cookie']) Cookie = res.headers['set-cookie'][0].split(';')[0];
      return { status: res.status, ok: res.status === 200, json: () => JSON.parse(res.text) };
    });
  }
  const operator = device(), phone = device();
  await operator.login('admin', f.password);
  const { code } = await operator.pair();
  await phone.redeem(code);
  assert.equal((await phone.auth()).authenticated, true);
  const ws = await phone.workspace();
  assert.ok(Array.isArray((await ws.state()).streams));
  await operator.revoke((await operator.devices()).devices[0].device);
  await assert.rejects(ws.state(), { status: 401 });
  assert.equal((await operator.auth()).authenticated, true);
  await operator.logout();
  assert.equal((await operator.auth()).authenticated, false);
});
