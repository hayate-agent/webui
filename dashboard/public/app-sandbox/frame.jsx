// Runs INSIDE the sandboxed iframe of an agent app (docs/AGENT-APPS.md). The frame has an opaque origin: it cannot touch the WebUI
// page, its cookies or its storage. It talks to the page only through postMessage; the page decides which tools exist.
// An app is a TSX module: `export default function App() { ... }`. Imports resolve to what is bundled here (react, recharts,
// lucide-react, hayate, hayate/ui, clsx) or, for anything else, to https://esm.sh at run time.
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as JsxRuntime from 'react/jsx-runtime';
import * as recharts from 'recharts';
import * as lucide from 'lucide-react';
import clsx from 'clsx';
import { transform } from 'sucrase';
import { Button } from '../ui/shadcn/button.tsx';
import { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent } from '../ui/shadcn/card.tsx';
import { Badge } from '../ui/shadcn/badge.tsx';
import { Input } from '../ui/shadcn/input.tsx';
import { Textarea } from '../ui/shadcn/textarea.tsx';
import { Alert, AlertTitle, AlertDescription } from '../ui/shadcn/alert.tsx';
import { Skeleton } from '../ui/shadcn/skeleton.tsx';
import { cn } from '../lib/utils.ts';

const post = message => parent.postMessage({ hayateApp: 1, ...message }, '*');

// ---- the `hayate` module: tools and chats of the agent this app belongs to ----
let tools = [];
const pending = new Map(); let counter = 0;
function callTool(name, args = {}) {
  if (typeof name !== 'string') return Promise.reject(new Error('callTool needs a tool name'));
  return new Promise((resolve, reject) => {
    const id = ++counter; pending.set(id, { resolve, reject });
    try { post({ type: 'call', id, tool: name, args: JSON.parse(JSON.stringify(args ?? {})) }); } catch (error) { pending.delete(id); reject(error); }
  });
}
function useTool(name, args = {}, { refresh } = {}) {
  const [state, setState] = React.useState({ data: undefined, error: undefined, loading: true });
  const key = JSON.stringify(args ?? {});
  const run = React.useCallback(() => {
    setState(old => ({ ...old, loading: true }));
    return callTool(name, JSON.parse(key)).then(data => setState({ data, error: undefined, loading: false }), error => setState(old => ({ data: old.data, error: error.message, loading: false })));
  }, [name, key]);
  React.useEffect(() => { run(); if (!refresh) return undefined; const timer = setInterval(run, Math.max(2, refresh) * 1000); return () => clearInterval(timer); }, [run, refresh]);
  return { ...state, reload: run };
}
const startChat = task => post({ type: 'start-chat', task: String(task ?? '') });
const sendMessage = text => post({ type: 'send-message', text: String(text ?? '') });
const hayate = { callTool, useTool, startChat, sendMessage, get tools() { return tools.map(tool => tool.name); } };
const ui = { Button, Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent, Badge, Input, Textarea, Alert, AlertTitle, AlertDescription, Skeleton, cn };

const bundled = {
  react: React, 'react/jsx-runtime': JsxRuntime, 'react/jsx-dev-runtime': JsxRuntime, 'react-dom': ReactDOM, 'react-dom/client': ReactDOMClient,
  recharts, 'lucide-react': lucide, clsx, hayate, 'hayate/ui': ui,
};

// Libraries from esm.sh must share THIS copy of React: an import map sends their `react` imports to blob modules re-exporting it.
function installImportMap() {
  const map = {};
  for (const name of ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']) {
    const module = bundled[name]; globalThis.__hayateModules ??= {}; globalThis.__hayateModules[name] = module;
    const names = Object.keys(module).filter(key => key !== 'default' && /^[A-Za-z_$][\w$]*$/.test(key));
    const code = `const m = globalThis.__hayateModules[${JSON.stringify(name)}]; export default m.default ?? m; export const { ${names.join(', ')} } = m;`;
    map[name] = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  }
  const script = document.createElement('script'); script.type = 'importmap'; script.textContent = JSON.stringify({ imports: map }); document.head.append(script);
}
const SPEC = /^(@[a-z0-9~._-]+\/)?[a-z0-9~._-]+(@[\w.^~<>=-]+)?(\/[\w./-]*)?$/i;
async function external(spec) {
  const url = /^https:\/\//.test(spec) ? spec : SPEC.test(spec) ? `https://esm.sh/${spec}${spec.includes('?') ? '&' : '?'}external=react,react-dom` : undefined;
  if (!url) throw new Error(`Cannot import "${spec}"`);
  const module = await import(url); return module.default !== undefined && Object.keys(module).length === 1 ? module.default : module;
}

class Boundary extends React.Component {
  state = { error: undefined };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { post({ type: 'error', message: String(error?.message ?? error) }); }
  render() { return this.state.error ? <pre className="m-2 whitespace-pre-wrap rounded-md border border-destructive p-3 text-sm text-destructive">{String(this.state.error.message ?? this.state.error)}</pre> : this.props.children; }
}

let root;
async function run(source) {
  const { code } = transform(source, { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: true, filePath: 'app.tsx' });
  const modules = new Map(Object.entries(bundled));
  for (const match of code.matchAll(/require\((["'])([^"']+)\1\)/g)) if (!modules.has(match[2])) modules.set(match[2], await external(match[2]));
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(spec => { if (!modules.has(spec)) throw new Error(`Cannot import "${spec}"`); const value = modules.get(spec); return value?.__esModule || typeof value !== 'object' ? value : value; }, module, module.exports);
  const exported = module.exports; const App = exported.default ?? exported.App;
  if (typeof App !== 'function') throw new Error('An app must `export default` a React component.');
  root ??= ReactDOMClient.createRoot(document.getElementById('root'));
  root.render(<Boundary><App /></Boundary>);
}

function theme(vars = {}) {
  const style = document.documentElement.style;
  for (const [name, value] of Object.entries(vars.vars ?? {})) if (/^--[a-z0-9-]{1,40}$/.test(name) && typeof value === 'string' && value.length < 120) style.setProperty(name, value);
  if (vars.colorScheme === 'dark' || vars.colorScheme === 'light') style.colorScheme = vars.colorScheme;
}

addEventListener('message', event => {
  if (event.source !== parent) return;
  const data = event.data; if (!data || data.hayateApp !== 1) return;
  if (data.type === 'theme') theme(data);
  if (data.type === 'result') { const entry = pending.get(data.id); if (!entry) return; pending.delete(data.id); data.ok ? entry.resolve(data.value) : entry.reject(new Error(String(data.error ?? 'failed'))); }
  if (data.type === 'init') {
    tools = Array.isArray(data.tools) ? data.tools : []; theme(data);
    run(String(data.source ?? '')).then(() => post({ type: 'running' }), error => post({ type: 'error', message: String(error?.message ?? error) }));
  }
});
addEventListener('error', event => post({ type: 'error', message: String(event.message) }));
addEventListener('unhandledrejection', event => post({ type: 'error', message: String(event.reason?.message ?? event.reason) }));

installImportMap();
let last = 0;
new ResizeObserver(() => { const height = Math.ceil(document.documentElement.getBoundingClientRect().height); if (height !== last) { last = height; post({ type: 'height', value: height }); } }).observe(document.documentElement);
post({ type: 'ready' });
