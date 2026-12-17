import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage();
 await page.setContent('<style>#scroll{height:500px;overflow:auto}article{height:80px;margin:0 0 16px}</style><div id="scroll"></div>');
 const source = await readFile(new URL('../dashboard/public/history-viewport.js', import.meta.url), 'utf8');
 await page.evaluate(async source => {
  const { createHistoryViewport } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const scroller = document.querySelector('#scroll');
  window.earlierCalls = 0;
  window.viewport = createHistoryViewport({ scroller, onEarlier: () => { window.earlierCalls++; }, render: message => { const node = document.createElement('article'); node.textContent = message.text; const details = document.createElement('details'); details.dataset.disclosureId = 'thinking:' + message.id; details.innerHTML = '<summary>Thinking</summary><p>Details</p>'; node.append(details); return node; } });
  scroller.append(window.viewport.element);
  window.messages = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), text: `Message ${i}` }));
  window.viewport.update(window.messages);
 }, source);
 assert.ok(await page.locator('article').count() <= 32);
 await page.locator('#scroll').evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
 await page.evaluate(() => new Promise(requestAnimationFrame));
 assert.ok((await page.locator('article').first().textContent()).startsWith('Message 0'));
 await page.locator('details[data-disclosure-id="thinking:0"]').evaluate(node => { node.open = true; });
 for (const position of [10000, 300000, 900000, 0]) {
  await page.locator('#scroll').evaluate((node, y) => { node.scrollTop = y; node.dispatchEvent(new Event('scroll')); }, position);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(await page.locator('article').count() <= 32, 'DOM stays bounded while navigating10Kmessages');
 }
 await page.locator('#scroll').evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
 await page.evaluate(() => new Promise(requestAnimationFrame));
 assert.ok((await page.locator('article').last().textContent()).startsWith('Message 9999'), 'newest messages remain reachable');
 await page.locator('#scroll').evaluate(node => { node.scrollTop = 200000; node.dispatchEvent(new Event('scroll')); });
 await page.evaluate(() => new Promise(requestAnimationFrame));
 const anchor = await page.locator('#scroll').evaluate(node => [...node.querySelectorAll('article')].find(row => row.getBoundingClientRect().bottom > node.getBoundingClientRect().top)?.dataset.historyId);
 await page.evaluate(() => window.viewport.update([...window.messages, { id: 'live-update', text: 'Latest output' }]));
 const afterAnchor = await page.locator('#scroll').evaluate(node => [...node.querySelectorAll('article')].find(row => row.getBoundingClientRect().bottom > node.getBoundingClientRect().top)?.dataset.historyId);
 assert.equal(afterAnchor, anchor, 'live update preserves older reading position');
 assert.equal(await page.evaluate(() => window.earlierCalls), 0, 'programmatic scrolling and layout must not drain all history');
 await page.locator('#scroll').evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })); });
 await page.evaluate(() => new Promise(requestAnimationFrame));
 assert.equal(await page.evaluate(() => window.earlierCalls), 1, 'upward user scrolling requests one earlier page');
 assert.equal(await page.locator('details[data-disclosure-id="thinking:0"]').evaluate(node => node.open), true, 'expanded disclosure survives window eviction and re-entry');
 await page.evaluate(() => { for (let i = 0; i < 100; i++) window.viewport.update([...window.messages, { id: 'live', text: `update${i}` }]); });
 assert.ok(await page.locator('article').count() <= 32, '100refreshes do not accumulate DOM');
 await page.setViewportSize({ width: 700, height: 700 });
 await page.locator('article').first().evaluate(node => { node.style.height = '240px'; });
 await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
 assert.ok(await page.locator('article').count() <= 32, 'resize and disclosure growth keep DOM bounded');
 assert.equal(await page.locator('article').first().evaluate(node => node.getBoundingClientRect().height), 240, 'resize measurement preserves existing row rather than replacing its DOM');
 // Jump to a message far away: it lands at the top of the view, the DOM stays bounded, unknown ids are refused.
 await page.setViewportSize({ width: 1000, height: 800 });
 // The reader scrolled by hand a moment ago; a jump to the top must still not fetch earlier pages.
 await page.locator('#scroll').evaluate(node => { node.scrollTop = 5000; node.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })); });
 await page.evaluate(() => new Promise(requestAnimationFrame));
 for (const id of ['7000', '0', '9999', '4321']) {
  const jumped = await page.evaluate(id => window.viewport.scrollToMessage(id), id);
  assert.equal(jumped, true);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const place = await page.locator('#scroll').evaluate((node, id) => { const row = node.querySelector(`[data-history-id="${id}"]`); return row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top : null; }, id);
  assert.notEqual(place, null, `message ${id} is rendered after the jump`);
  assert.ok(place >= -2 && place < 400, `message ${id} is in view after the jump (top offset ${place})`);
  assert.ok(await page.locator('article').count() <= 32, 'jump keeps the DOM bounded');
 }
 assert.equal(await page.evaluate(() => window.viewport.scrollToMessage('does-not-exist')), false);
 assert.equal(await page.evaluate(() => window.earlierCalls), 1, 'jumping must not drain history');
 await page.evaluate(() => window.viewport.destroy());
 // Energy, short against long history: a stream frame re-renders the chat with the SAME history (new objects, same content). That must not
 // render or measure a single row, however long the history is; a really new message costs work bounded by the window, not by the history.
 const scaling = await page.evaluate(async source => {
  const { createHistoryViewport } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const counted = { rects: 0, renders: 0 }; const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () { counted.rects++; return rect.call(this); };
  const run = length => {
   const scroller = document.createElement('div'); scroller.style.cssText = 'height:500px;overflow:auto'; document.body.append(scroller);
   const viewport = createHistoryViewport({ scroller, render: message => { counted.renders++; const node = document.createElement('article'); node.textContent = message.text; return node; } });
   scroller.append(viewport.element);
   const history = Array.from({ length }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', text: `Message ${i} `.repeat(1 + i % 7) }));
   viewport.update(history); viewport.scrollToEnd();
   const frame = () => { counted.rects = 0; counted.renders = 0; const changed = viewport.update(history.map(message => ({ ...message }))); viewport.followEnd(); return { changed, ...counted }; };
   const frames = Array.from({ length: 50 }, frame);
   counted.rects = 0; counted.renders = 0; viewport.update([...history, { id: 'new', role: 'assistant', text: 'A new answer' }]);
   const appended = { ...counted, mounted: scroller.querySelectorAll('article').length, last: scroller.querySelector('article:last-of-type')?.textContent };
   viewport.destroy(); scroller.remove();
   return { frames: frames.reduce((sum, item) => ({ changed: sum.changed || item.changed, rects: sum.rects + item.rects, renders: sum.renders + item.renders }), { changed: false, rects: 0, renders: 0 }), appended };
  };
  try { return { short: run(20), long: run(200) }; } finally { Element.prototype.getBoundingClientRect = rect; }
 }, source);
 for (const [name, result] of Object.entries(scaling)) {
  assert.deepEqual(result.frames, { changed: false, rects: 0, renders: 0 }, `${name} history: 50 stream frames with the same history render and measure nothing ${JSON.stringify(result.frames)}`);
  assert.equal(result.appended.renders, 1, `${name} history: a new message renders exactly its own row`);
  assert.equal(result.appended.last, 'A new answer', `${name} history: the new message is shown`);
 }
 assert.ok(scaling.long.appended.mounted <= 120 && scaling.long.appended.rects <= scaling.short.appended.rects * 4 + 40, `layout work for a new message is bounded by the window, not by the history ${JSON.stringify(scaling)}`);
 // A streaming answer is the LIVE row at the end of the list; every delta changes it. Only that row is drawn again and measured: the work
 // per delta is the same for 50 and for 5000 messages (5000 is a synthetic bound for this component; the chat keeps at most 1000).
 const live = await page.evaluate(async source => {
  const { createHistoryViewport } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const counted = { rects: 0, renders: 0 }; const rect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () { counted.rects++; return rect.call(this); };
  const run = length => {
   const scroller = document.createElement('div'); scroller.style.cssText = 'height:500px;overflow:auto'; document.body.append(scroller);
   const viewport = createHistoryViewport({ scroller, render: message => { counted.renders++; const node = document.createElement('article'); node.textContent = message.text; return node; } });
   scroller.append(viewport.element);
   const history = Array.from({ length }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', text: `Message ${i} `.repeat(1 + i % 7) }));
   const answer = text => ({ id: 'live-answer', role: 'assistant', live: true, text });
   viewport.update([...history, answer('A')]); viewport.scrollToEnd();
   const firstRow = scroller.querySelector('article');
   counted.rects = 0; counted.renders = 0; let changed = false; const started = performance.now();
   for (let i = 1; i <= 50; i++) { changed = viewport.update([...history, answer('A'.repeat(1 + i * 40))]) || changed; viewport.followEnd(); }
   const elapsed = performance.now() - started;
   const result = { changed, rects: counted.rects, renders: counted.renders, elapsed, kept: firstRow.isConnected, liveText: scroller.querySelector('article:last-of-type').textContent.length, atEnd: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2 };
   viewport.destroy(); scroller.remove();
   return result;
  };
  try { return { short: run(50), long: run(5000) }; } finally { Element.prototype.getBoundingClientRect = rect; }
 }, source);
 for (const [name, result] of Object.entries(live)) {
  assert.equal(result.changed, false, `${name}: a live delta reports no change of the history`);
  assert.equal(result.renders, 50, `${name}: 50 deltas draw the live row 50 times and nothing else ${JSON.stringify(result)}`);
  assert.ok(result.rects <= 50 * 2, `${name}: a delta measures the live row only ${JSON.stringify(result)}`);
  assert.equal(result.kept, true, `${name}: the rows above the live answer keep their nodes`);
  assert.equal(result.liveText, 1 + 50 * 40, `${name}: the newest text is shown`);
  assert.equal(result.atEnd, true, `${name}: a reader at the end stays at the end`);
 }
 assert.equal(live.long.rects, live.short.rects, `layout work per delta does not grow with the history ${JSON.stringify(live)}`);
 // Prefix accesses: how often a live delta reads an entry of the history IN FRONT of the live answer (counted on the list itself).
 // update() still compares that prefix on every delta (index by index, identity first); updateLive() - which the chat calls on a frame it
 // verified as live-only (same stream view, same history revision) - copies the list once and then never reads the prefix again.
 const prefix = await page.evaluate(async source => {
  const { createHistoryViewport } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const run = (length, live) => {
   const scroller = document.createElement('div'); scroller.style.cssText = 'height:500px;overflow:auto'; document.body.append(scroller);
   let renders = 0;
   const viewport = createHistoryViewport({ scroller, render: message => { renders++; const node = document.createElement('article'); node.textContent = message.text; return node; } });
   scroller.append(viewport.element);
   const history = Array.from({ length }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', text: `Message ${i} `.repeat(1 + i % 7) }));
   const answer = text => ({ id: 'live-answer', role: 'assistant', live: true, text });
   let reads = 0, counting = false;
   const counted = list => new Proxy(list, { get(target, key, receiver) { if (counting && typeof key === 'string' && /^\d+$/.test(key) && Number(key) < length) reads++; return Reflect.get(target, key, receiver); } });
   viewport.update(counted([...history, answer('A')])); viewport.scrollToEnd();
   const perDelta = []; renders = 0; counting = true;
   for (let i = 1; i <= 50; i++) { const before = reads; const message = answer('A'.repeat(1 + i * 40)); if (live) viewport.updateLive(message); else viewport.update(counted([...history, message])); viewport.followEnd(); perDelta.push(reads - before); }
   counting = false;
   const result = { first: perDelta[0], rest: perDelta.slice(1).reduce((sum, value) => sum + value, 0), renders, liveText: scroller.querySelector('article:last-of-type').textContent.length };
   viewport.destroy(); scroller.remove();
   return result;
  };
  return { scan: { short: run(50, false), long: run(5000, false) }, live: { short: run(50, true), long: run(5000, true) } };
 }, source);
 for (const name of ['short', 'long']) {
  const length = name === 'short' ? 50 : 5000;
  assert.ok(prefix.scan[name].rest >= 49 * length, `${name}: update() reads the whole prefix on every delta (the cost updateLive removes) ${JSON.stringify(prefix)}`);
  assert.ok(prefix.live[name].first <= length, `${name}: updateLive copies the list once ${JSON.stringify(prefix)}`);
  assert.equal(prefix.live[name].rest, 0, `${name}: deltas 2..50 read no history entry in front of the live answer ${JSON.stringify(prefix)}`);
  assert.equal(prefix.live[name].renders, 50, `${name}: every delta still redraws the live row ${JSON.stringify(prefix)}`);
  assert.equal(prefix.live[name].liveText, 1 + 50 * 40, `${name}: the newest live text is shown ${JSON.stringify(prefix)}`);
 }
 // Over REAL frames: every delta makes the live row taller, followEnd() moves scrollTop, the browser fires `scroll`, and the scheduled frame
 // runs. Reads of the history entries in front of the live answer are counted on the messages themselves (an `id` getter), so a private copy of
 // the list does not hide them. Following the end with the end window shown must not walk the history from its first message per frame.
 const frames = await page.evaluate(async source => {
  const { createHistoryViewport } = await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const run = async length => {
   const scroller = document.createElement('div'); scroller.style.cssText = 'height:500px;overflow:auto'; document.body.append(scroller);
   let renders = 0, reads = 0, counting = false;
   const viewport = createHistoryViewport({ scroller, render: message => { renders++; const node = document.createElement('article'); node.style.whiteSpace = 'pre-wrap'; node.textContent = message.text; return node; } });
   scroller.append(viewport.element);
   const history = Array.from({ length }, (_, i) => { const message = { role: i % 2 ? 'assistant' : 'user', text: `Message ${i} `.repeat(1 + i % 7) }; Object.defineProperty(message, 'id', { enumerable: true, get() { if (counting) reads++; return String(i); } }); return message; });
   const answer = text => ({ id: 'live-answer', role: 'assistant', live: true, text });
   viewport.update([...history, answer('A')]); viewport.scrollToEnd(); await frame(); await frame();
   const firstRow = scroller.querySelector('article');
   let scrolls = 0; scroller.addEventListener('scroll', () => { if (counting) scrolls++; });
   const perFrame = []; let grew = 0, lastHeight = scroller.scrollHeight; renders = 0; counting = true;
   for (let i = 1; i <= 30; i++) {
    const before = reads;
    viewport.updateLive(answer(Array.from({ length: i }, (_, line) => `line ${line}`).join('\n')));
    viewport.followEnd(); await frame();
    if (scroller.scrollHeight > lastHeight) grew++; lastHeight = scroller.scrollHeight;
    perFrame.push(reads - before);
   }
   // The same list again (an identical full update) keeps the private copy: the next delta copies nothing and reads no history entry.
   const copy = viewport.update; let identical;
   { const list = [...history, answer(Array.from({ length: 30 }, (_, line) => `line ${line}`).join('\n'))]; const before = reads; identical = { changed: copy(list), reads: reads - before }; }
   { const before = reads; viewport.updateLive(answer(Array.from({ length: 31 }, (_, line) => `line ${line}`).join('\n'))); viewport.followEnd(); await frame(); identical.next = reads - before; }
   counting = false;
   const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2, drawn = renders, kept = firstRow.isConnected;
   // A real scroll of the reader still repaints the window (the history is reachable).
   scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })); scroller.scrollTop = 0; await frame(); await frame();
   const top = scroller.querySelector('article')?.textContent.startsWith('Message 0');
   const result = { perFrame: perFrame.reduce((sum, value) => sum + value, 0), maxFrame: Math.max(...perFrame), grew, scrolls, renders: drawn, identical, atEnd, kept, top };
   viewport.destroy(); scroller.remove();
   return result;
  };
  return { short: await run(50), long: await run(5000) };
 }, source);
 for (const [name, result] of Object.entries(frames)) {
  assert.ok(result.grew >= 25 && result.scrolls >= 25, `${name}: the live row really grew and the view really scrolled on (almost) every frame ${JSON.stringify(frames)}`);
  assert.equal(result.atEnd, true, `${name}: the reader at the end stays at the end ${JSON.stringify(frames)}`);
  assert.equal(result.kept, true, `${name}: the rows above the live answer keep their nodes`);
  assert.ok(result.maxFrame <= 64, `${name}: a following frame reads at most the mounted window, not the history from its first message ${JSON.stringify(frames)}`);
  assert.equal(result.renders, 31, `${name}: every delta redraws the live row ${JSON.stringify(frames)}`);
  assert.equal(result.identical.changed, false, `${name}: an identical full update reports no change`);
  assert.ok(result.identical.next <= 64, `${name}: after an identical full update the next delta does not copy and walk the list again ${JSON.stringify(frames)}`);
  assert.equal(result.top, true, `${name}: a real scroll by the reader still repaints the window`);
 }
 assert.ok(frames.long.perFrame <= frames.short.perFrame + 64, `history reads per following frame do not grow with the history ${JSON.stringify(frames)}`);
 console.log('History viewport:10Kmessages, scrolling and100updates keep at most32message nodes; stream frames with an unchanged history (20 or 200 messages) measure nothing.');
 console.log(JSON.stringify(scaling)); console.log(JSON.stringify(live)); console.log(JSON.stringify(prefix)); console.log(JSON.stringify(frames));
} finally { await browser.close(); }
