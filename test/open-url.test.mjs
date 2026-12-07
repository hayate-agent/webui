import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUrl, openUrl, MAX_URL } from '../dashboard/public/ui/dashboard/open-url.js';

test('only plain http/https links pass', () => {
  assert.equal(cleanUrl(' https://mail.example.com/#inbox/42 '), 'https://mail.example.com/#inbox/42');
  assert.equal(cleanUrl('http://intranet.local/ticket?id=7'), 'http://intranet.local/ticket?id=7');
  for (const bad of ['', '   ', 5, null, undefined, {}, ['https://x.y'], 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<b>x</b>',
    'file:///etc/passwd', 'mailto:a@b.c', '//evil.example', 'example.com', 'https://user:pw@example.com/', 'https://x.y/' + 'a'.repeat(MAX_URL)])
    assert.equal(cleanUrl(bad), undefined, String(bad).slice(0, 30));
});

test('opens in a new tab without opener or referrer, and refuses anything else', () => {
  const calls = [];
  const win = { opener: 'page' };
  const open = (...args) => { calls.push(args); return win; };
  assert.equal(openUrl('https://example.com/a', open), true);
  assert.deepEqual(calls, [['https://example.com/a', '_blank', 'noopener,noreferrer']]);
  assert.equal(win.opener, null);
  assert.equal(openUrl('javascript:alert(1)', open), false);
  assert.equal(calls.length, 1, 'a refused link never reaches window.open');
  assert.equal(openUrl('https://example.com', undefined), false, 'no window (server render): nothing happens');
  assert.equal(openUrl('https://example.com', () => null), true, 'a popup blocker returning null is not an error');
});
