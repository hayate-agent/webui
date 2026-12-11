// Renders dashboard/public/favicon.svg to apple-touch-icon.png (180), icon-192/512.png, favicon.ico (PNG-in-ICO, 32 px) and the
// maskable PWA icons icon-maskable-192/512.png (full-bleed background, the glyph inside the central 80% safe zone).
// Run by hand after changing the SVG: `node scripts/make-icons.mjs` (needs Playwright's Chromium). Outputs are committed.
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
const svg = await readFile('dashboard/public/favicon.svg', 'utf8');
const browser = await chromium.launch();
const render = async size => { const page = await browser.newPage({ viewport: { width: size, height: size } }); await page.setContent(`<body style="margin:0">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body>`); const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } }); await page.close(); return png; };
await writeFile('dashboard/public/apple-touch-icon.png', await render(180));
await writeFile('dashboard/public/icon-192.png', await render(192));
await writeFile('dashboard/public/icon-512.png', await render(512));
// Maskable: the launcher crops to any shape inside a circle of 40% radius; the glyph is scaled to 60% and centred, the background fills the square.
const maskable = async size => { const page = await browser.newPage({ viewport: { width: size, height: size } }); const glyph = svg.replace(/<rect[^>]*\/>/, '').replace('<svg ', '<svg width="60%" height="60%" '); await page.setContent(`<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:#236450">${glyph}</body>`); const png = await page.screenshot({ clip: { x: 0, y: 0, width: size, height: size } }); await page.close(); return png; };
await writeFile('dashboard/public/icon-maskable-192.png', await maskable(192));
await writeFile('dashboard/public/icon-maskable-512.png', await maskable(512));
const png32 = await render(32);
const header = Buffer.alloc(22); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4); header[6] = 32; header[7] = 32; header.writeUInt16LE(1, 10); header.writeUInt16LE(32, 12); header.writeUInt32LE(png32.length, 14); header.writeUInt32LE(22, 18);
await writeFile('dashboard/public/favicon.ico', Buffer.concat([header, png32]));
await browser.close();
