import { compile } from '@tailwindcss/node';
import { themesCss } from './themes-css.mjs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { webuiVersion } from './version.mjs';
await mkdir('dist/public', { recursive: true });
const candidates = new Set();
async function scan(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) await scan(file);
    else if (/\.[jt]sx?$/.test(file)) for (const token of (await readFile(file, 'utf8')).split(/[\s"'`<>={}]+/)) candidates.add(token);
  }
}
await scan('dashboard/public/ui');
const compiler = await compile(await readFile('dashboard/public/components.css', 'utf8'), { base: resolve('dashboard/public'), onDependency() {} });
await writeFile('dist/public/components.css', compiler.build([...candidates]));
// app.js must stay small: the dashboard bundle (OpenUI + zod) is loaded on demand from /dashboard.js.
// Keep the markdown parser and sanitizer in a separate module while preserving
// synchronous rendering and keeping their code out of app.js.
const markdownVendor = { name: 'markdown-vendor', setup(build) {
  build.onResolve({ filter: /^(marked|dompurify)$/ }, () => ({ path: '/markdown-vendor.js', external: true }));
} };
await build({ entryPoints: ['dashboard/public/markdown-vendor.js'], bundle: true, format: 'esm', minify: true, legalComments: 'external', outfile: 'dist/public/markdown-vendor.js' });
await build({ entryPoints: ['dashboard/public/app.js'], bundle: true, jsx: 'automatic', format: 'esm', minify: true, legalComments: 'external', outfile: 'dist/public/app.js', external: ['/dashboard.js', '/speech-request.js', '/startup-request.js', '/agent-administration.js'], plugins: [markdownVendor] });
await build({ entryPoints: ['dashboard/public/dashboard-entry.js'], bundle: true, jsx: 'automatic', format: 'esm', minify: true, outfile: 'dist/public/dashboard.js' });
// The agent-app frame (docs/AGENT-APPS.md): its own bundle (React, recharts, lucide, sucrase, shadcn) loaded only inside the sandboxed iframe.
await mkdir('dist/public/app-sandbox', { recursive: true });
await build({ entryPoints: ['dashboard/public/app-sandbox/frame.jsx'], bundle: true, jsx: 'automatic', format: 'iife', minify: true, outfile: 'dist/public/app-sandbox/frame.js', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error' });
await copyFile('node_modules/@tailwindcss/browser/dist/index.global.js', 'dist/public/app-sandbox/tailwind.js');
await copyFile('dashboard/public/app-sandbox.html', 'dist/public/app-sandbox.html');
await copyFile('dashboard/public/index.html', 'dist/public/index.html');
await copyFile('dashboard/public/agent-administration.js', 'dist/public/agent-administration.js');
await copyFile('dashboard/public/speech-request.js', 'dist/public/speech-request.js');
await build({ entryPoints: ['dashboard/public/startup-request.js'], bundle: true, format: 'esm', minify: true, outfile: 'dist/public/startup-request.js' });
for (const icon of ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png', 'manifest.webmanifest', 'sw.js']) await copyFile('dashboard/public/' + icon, 'dist/public/' + icon);
// The running version is read back from the served bundle, never from a manifest:
// `<package version>+<short revision>`, identical for full/shallow/git-less builds.
await writeFile('dist/public/build-info.json', JSON.stringify(webuiVersion({ git: (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(), pkg: JSON.parse(await readFile('package.json', 'utf8')), env: process.env, archived: await readFile('scripts/revision.txt', 'utf8').catch(() => '') })) + '\n');
// Legacy hand-written CSS lives in its own cascade layer BELOW Tailwind utilities. Unlayered rules
// always beat layered ones, which silently disabled every shadcn utility class on elements the
// legacy sheets also style (measured: radius/border/height stayed legacy). The order statement is
// repeated in each sheet so the layer order is fixed whichever sheet loads first.
const generated = { 'themes.css': themesCss() };
for (const file of ['style.css', 'themes.css', 'workspace-polish.css', 'chat-output.css', 'chat-surface.css', 'mobile.css']) {
  const css = generated[file] ?? await readFile('dashboard/public/' + file, 'utf8');
  await writeFile('dist/public/' + file, `@layer legacy, theme, base, components, utilities;\n@layer legacy {\n${css}\n}\n`);
}
