import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// The rail starts hidden (nothing to show yet). Its first placement must use ITS OWN height (the scroller is taller: the rail has a margin),
// not the scroller's: placing for the wrong height and again after the resize drops circles, one of them perhaps under the pointer.
const bundle = (await build({ stdin: { contents: "export { createTimelineRail } from './timeline-rail.js';", resolveDir: 'dashboard/public' }, bundle: true, write: false, format: 'iife', globalName: 'TR', platform: 'browser', jsx: 'automatic', loader: { '.js': 'jsx' } })).outputFiles[0].text;
// The rail's own rules from the stylesheet (its margin makes it shorter than the scroller).
const css = (await readFile(new URL('../dashboard/public/components.css', import.meta.url), 'utf8')).split('\n').filter(line => /^\s*\.timeline-rail/.test(line)).join('\n');
const browser = await chromium.launch({ headless: true });
try {
 const page = await browser.newPage({ viewport: { width: 600, height: 700 } });
 await page.setContent(`<style>${css} body{margin:0} #row{display:flex;height:631px} #scroll{flex:1;height:631px;overflow:auto}</style><div id="row"><div id="scroll"></div></div>`);
 await page.addScriptTag({ content: bundle });
 const result = await page.evaluate(async () => {
  const scroller = document.querySelector('#scroll'), total = 3000, every = 12;
  const marks = []; for (let i = 0; i < total; i += every) marks.push({ id: `m${i}`, index: i, at: Date.UTC(2026, 10, 29) + i * 60000, text: `Question number ${i}` });
  const viewport = { firstVisibleId: () => undefined };
  const rail = window.TR.createTimelineRail({ scroller, source: () => ({ marks, total, loaded: [], viewport, tail: true }), jump: () => {} });
  const dropped = []; let placements = 0;
  new MutationObserver(list => { for (const record of list) { for (const node of record.removedNodes) if (node.classList?.contains('timeline-rail-dot')) dropped.push(node.dataset.messageId); if (record.type === 'attributes') placements++; } })
   .observe(rail.element, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
  document.querySelector('#row').append(rail.element);
  const frames = n => new Promise(resolve => { const tick = () => (n-- > 0 ? requestAnimationFrame(tick) : resolve()); tick(); });
  rail.refresh(); await frames(2);
  const tops = () => [...rail.element.querySelectorAll('.timeline-rail-dot')].map(dot => parseFloat(dot.style.top));
  const first = { count: tops().length, maxTop: Math.max(...tops()) };
  const firstPlacements = placements;
  await frames(10); await new Promise(resolve => setTimeout(resolve, 200)); await frames(4);
  return { first, height: rail.element.clientHeight, scrollerHeight: scroller.clientHeight, dropped, moved: placements - firstPlacements, count: tops().length, hidden: rail.element.hidden };
 });
 const seen = JSON.stringify(result);
 assert.ok(result.height < result.scrollerHeight, `the test needs a rail shorter than the scroller: ${seen}`);
 assert.equal(result.hidden, false);
 assert.ok(result.first.maxTop <= result.height, `the first placement fits the rail's own height: ${seen}`);
 assert.deepEqual(result.dropped, [], `no circle is drawn and dropped again: ${seen}`);
 assert.equal(result.moved, 0, `no circle is moved after the first placement: ${seen}`);
 assert.equal(result.count, result.first.count);
 console.log(`Timeline rail: placed once for its own height (${result.height}px, scroller ${result.scrollerHeight}px), ${result.count} circles, none dropped or moved.`);
} finally { await browser.close(); }
