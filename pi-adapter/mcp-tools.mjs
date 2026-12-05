import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpClient, StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp';

// Dashboard tools of a PI host = the MCP servers the operator configured for PI (~/.pi/agent/mcp.json), by default,
// with the same rules as every Hayate agent (docs/DASHBOARD-TOOLS.md):
//  - one name per (server, tool), never depending on discovery order: the plain PI name `mcp__<server>__<tool>`,
//    or a hash of the exact pair when the plain form cannot carry it unambiguously (same function as Hayate Core);
//  - `read` only when the server itself declares readOnlyHint; everything else is a write; a read claim is checked
//    again against the server at execution time;
//  - only enabled servers, never `hidden` ones/tools; a result above MAX_RESULT is refused (relay limit 250 000).
// 63 + list_sessions = the 64 tools a browser accepts in total.
export const MAX_TOOLS = 63, MAX_RESULT = 150_000, IDLE_MS = 60_000, CONNECT_MS = 15_000, CALL_MS = 60_000;

export function dashboardToolName(server, tool) {
 const word = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
 const plain = `mcp__${server}__${tool}`;
 if (word.test(server) && word.test(tool) && plain.length <= 80) return plain;
 const hash = createHash('sha256').update(`${server.length}:${server}\0${tool}`).digest('hex').slice(0, 16);
 return `mcph_${hash}_${`${server}_${tool}`.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50)}`;
}

const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The user's login environment holds secrets a launchd/systemd service does not inherit (`~/.zshenv`). */
function shellVariable(name, shell = process.env.SHELL || '/bin/sh') {
 return new Promise(resolve => execFile(shell, ['-c', 'printenv "$1"', 'sh', name], { timeout: 5000, encoding: 'utf8' }, (error, stdout) => resolve(error ? undefined : stdout.replace(/\n$/, '') || undefined)));
}

/** `${NAME}` templates only. `!command` values are never executed here: such a server is skipped. */
async function resolveValue(value, env, lookup) {
 if (typeof value !== 'string' || value.startsWith('!')) return undefined;
 let out = '';
 let last = 0;
 for (const match of value.matchAll(VARIABLE)) {
  const found = env[match[1]] ?? await lookup(match[1]);
  if (found === undefined) return undefined;
  out += value.slice(last, match.index) + found;
  last = match.index + match[0].length;
 }
 return out + value.slice(last);
}

async function resolveMap(map, env, lookup) {
 const out = {};
 for (const [key, value] of Object.entries(map ?? {})) {
  const resolved = await resolveValue(value, env, lookup);
  if (resolved === undefined) return undefined;
  out[key] = resolved;
 }
 return out;
}

const expandHome = value => value === '~' ? os.homedir() : typeof value === 'string' && value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;

export function mcpConfigFile(env = process.env) {
 return path.join(env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR) : path.join(os.homedir(), '.pi', 'agent'), 'mcp.json');
}

/**
 * @param {{ configFile?: string, env?: Record<string,string|undefined>, lookup?: (name: string) => Promise<string|undefined>,
 *           createTransport?: (server: object) => object, idleMs?: number }} options
 */
export function createMcpTools({ configFile = mcpConfigFile(), readServers, env = process.env, lookup = shellVariable, createTransport, idleMs = IDLE_MS } = {}) {
 const pool = new Map();
 let stopped = false;

 // `readServers` lets another host (Hermes: config.yaml) supply the same {name, config} shape; everything below is shared.
 const servers = async () => {
  if (readServers) return (await readServers().catch(() => [])).filter(({ name, config }) => SERVER_NAME.test(name) && config && typeof config === 'object' && !Array.isArray(config)
   && config.enabled !== false && config.exposure !== 'hidden' && (typeof config.url === 'string' || typeof config.command === 'string'));
  let parsed;
  try { parsed = JSON.parse(await readFile(configFile, 'utf8')); } catch { return []; }
  const entries = parsed && typeof parsed === 'object' && parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers) ? Object.entries(parsed.mcpServers) : [];
  return entries.filter(([name, config]) => SERVER_NAME.test(name) && config && typeof config === 'object' && !Array.isArray(config)
   && config.enabled !== false && config.exposure !== 'hidden' && (typeof config.url === 'string' || typeof config.command === 'string'))
   .map(([name, config]) => ({ name, config }));
 };

 const transportFor = async ({ name, config }) => {
  if (createTransport) return createTransport({ name, config });
  if (typeof config.url === 'string') {
   const url = new URL(config.url);
   if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw Error('MCP server URL must be https or loopback');
   const headers = await resolveMap(config.headers, env, lookup);
   if (!headers) throw Error('MCP server header cannot be resolved');
   return new StreamableHttpTransport({ url, headers });
  }
  const serverEnv = await resolveMap(config.env, env, lookup);
  if (!serverEnv) throw Error('MCP server env cannot be resolved');
  return new StdioTransport({ command: expandHome(config.command), args: Array.isArray(config.args) ? config.args.map(expandHome) : [], cwd: typeof config.cwd === 'string' ? path.resolve(os.homedir(), expandHome(config.cwd)) : os.homedir(), env: serverEnv, stderr: 'pipe' });
 };

 const open = server => {
  const held = pool.get(server.name);
  if (held) { clearTimeout(held.timer); held.timer = setTimeout(() => drop(server.name, held), idleMs); held.timer.unref?.(); return held.opening; }
  const next = { timer: undefined, opening: undefined, client: undefined };
  next.opening = (async () => {
   const client = new McpClient({ name: 'hayate-webui', version: '1' });
   const transport = await transportFor(server);
   const guard = AbortSignal.timeout(CONNECT_MS);
   try { await Promise.race([client.connect(transport), new Promise((_, reject) => guard.addEventListener('abort', () => reject(Error('MCP connect timeout')), { once: true }))]); }
   catch (error) { void client.close().catch(() => {}); void transport.close?.().catch?.(() => {}); throw error; }
   next.client = client;
   client.onClose?.(() => { if (pool.get(server.name) === next) pool.delete(server.name); });
   return client;
  })();
  next.opening.catch(() => { if (pool.get(server.name) === next) pool.delete(server.name); });
  next.timer = setTimeout(() => drop(server.name, next), idleMs); next.timer.unref?.();
  pool.set(server.name, next);
  return next.opening;
 };
 const drop = (name, held) => {
  clearTimeout(held.timer);
  if (pool.get(name) === held) pool.delete(name);
  void held.opening.then(client => client.close()).catch(() => {});
 };
 const hidden = (config, tool) => config.toolExposure && typeof config.toolExposure === 'object' && config.toolExposure[tool] === 'hidden' || typeof config.toolFilter === 'function' && config.toolFilter(tool) === false;

 /** Every tool of every usable server. A server that cannot connect is skipped, never fatal. */
 const list = async () => {
  if (stopped) return [];
  const found = [], taken = new Set();
  for (const server of await servers()) {
   try {
    const client = await open(server);
    for (const tool of await client.listTools()) {
     if (typeof tool?.name !== 'string' || hidden(server.config, tool.name)) continue;
     const name = dashboardToolName(server.name, tool.name);
     if (taken.has(name)) continue;
     taken.add(name);
     found.push({ name, kind: tool.annotations?.readOnlyHint === true ? 'read' : 'write', server: server.name, tool: tool.name, ...(typeof tool.description === 'string' && tool.description ? { description: tool.description.slice(0, 300) } : {}) });
    }
   } catch { const held = pool.get(server.name); if (held) drop(server.name, held); }
  }
  return found.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'read' ? -1 : 1).slice(0, MAX_TOOLS);
 };

 /** Runs one listed tool. The name must be in the current list; nothing else is reachable. */
 const call = async (name, args, { readOnly = false, signal } = {}) => {
  if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) throw Error('Invalid dashboard tool call');
  const tool = (await list()).find(item => item.name === name);
  if (!tool) throw Error('Dashboard tool not found');
  if (readOnly === true && tool.kind !== 'read') throw Error('Dashboard tool is not read-only');
  const server = (await servers()).find(item => item.name === tool.server);
  if (!server || hidden(server.config, tool.tool)) throw Error('Dashboard tool not found');
  const client = await open(server);
  if (readOnly === true) {
   // A read claim is decided on what the server declares NOW, for exactly this tool.
   const current = (await client.listTools()).find(item => item.name === tool.tool);
   if (current?.annotations?.readOnlyHint !== true) throw Error('Dashboard tool is not read-only');
  }
  let result;
  try { result = await client.callTool(tool.tool, args, { signal: signal ?? AbortSignal.timeout(CALL_MS), timeoutMs: CALL_MS }); }
  catch (error) { const held = pool.get(server.name); if (held && client.connectionState !== 'connected') drop(server.name, held); throw error; }
  const text = (result.content ?? []).filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n');
  if (result.isError) throw Error(text.slice(0, 500) || 'Tool failed');
  let value = result.structuredContent;
  if (value === undefined) { try { value = JSON.parse(text); } catch { value = text; } }
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > MAX_RESULT) throw Error('Tool result too large for a dashboard');
  return value;
 };

 return { list, call, async stop() { stopped = true; for (const [name, held] of [...pool]) drop(name, held); } };
}
