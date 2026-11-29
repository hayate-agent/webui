import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, messageTime } from '../dashboard/public/ui/message-time.js';

// Native Hayate agents store the receive time as `at`; PI entries as `timestamp`. Both must show a time.
test('message time comes from `timestamp` (PI) or `at` (Hayate agents)', () => {
  assert.equal(messageTime({ timestamp: 1700000000000 }), 1700000000000);
  assert.equal(messageTime({ at: 1700000001000 }), 1700000001000);
  assert.equal(messageTime({ timestamp: 5, at: 9 }), 5);
  assert.equal(messageTime({ id: 'x' }), undefined);
  assert.equal(messageTime({ at: null }), undefined);
});
test('clock formats a time of today as HH:MM and an older day with the date', () => {
  const now = new Date(2026, 10, 27, 12, 0, 0);
  const today = new Date(2026, 10, 27, 9, 5, 0).getTime();
  assert.match(clock(today, now), /^\d{1,2}[:.]\d{2}/);
  assert.doesNotMatch(clock(today, now), /27/);
  assert.match(clock(new Date(2026, 10, 20, 9, 5).getTime(), now), /20/);
  assert.equal(clock(undefined, now), '');
});

test('a Hayate-agent message (only `at`) renders a <time>; a tool result and a message without time do not', async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const os = await import('node:os'), path = await import('node:path');
  // Inside the project so the bundle resolves react/react-dom from node_modules (they stay external).
  const dir = await mkdtemp(path.join(new URL('../node_modules/', import.meta.url).pathname, '.msg-time-'));
  try {
    const outfile = path.join(dir, 'message.mjs');
    await build({ entryPoints: [new URL('../dashboard/public/ui/message.jsx', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'node', packages: 'external', jsx: 'automatic', outfile, logLevel: 'silent', absWorkingDir: new URL('..', import.meta.url).pathname });
    const { Message } = await import(outfile);
    const { renderToStaticMarkup } = await import('react-dom/server');
    const React = await import('react');
    const html = message => renderToStaticMarkup(React.createElement(Message, { message, expanded: new Set() }));
    const at = 1700000000000;
    assert.match(html({ id: 'a', role: 'assistant', text: 'hi', at }), new RegExp(`<time class="tui-time" dateTime="${at}">`));
    assert.match(html({ id: 'u', role: 'user', text: 'hi', at }), /<time class="tui-time"/);
    assert.match(html({ id: 'p', role: 'assistant', text: 'hi', timestamp: at }), /<time class="tui-time"/);
    assert.doesNotMatch(html({ id: 'n', role: 'assistant', text: 'hi' }), /<time/);
    assert.doesNotMatch(html({ id: 't', role: 'toolResult', text: 'out', at }), /<time/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
