import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { createMcpTools } from '../pi-adapter/mcp-tools.mjs';

// Dashboard tools of a Hermes host = the MCP servers the operator configured for Hermes (`mcp_servers` in
// config.yaml), by default, with the same names, read/write marks and limits as PI and every Hayate agent
// (pi-adapter/mcp-tools.mjs). Hermes itself has no route to call one of its MCP tools, so the adapter talks to
// those servers directly - read-only, from the same file Hermes reads.
//  - `${NAME}` in url/headers/env comes from the process environment, else from Hermes' own `.env`.
//  - tools.include / tools.exclude (names or `*` globs) are honoured like Hermes does.
//  - `auth: oauth`: only a token Hermes has stored and that is still valid is used, as a bearer header. The adapter never
//    refreshes it (the refresh token is Hermes' to rotate); an expired one makes that server unavailable until Hermes renews it.

export const hermesHome = (env = process.env, profile) => {
  const root = env.HERMES_HOME ? env.HERMES_HOME : path.join(os.homedir(), '.hermes');
  return profile ? path.join(root, 'profiles', profile) : root;
};

const glob = pattern => new RegExp('^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
const names = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(item => typeof item === 'string') : undefined)?.map(glob);

/** Hermes' rule: an explicit include list is a whitelist (an empty one registers nothing), else exclude is a blacklist. */
export function toolFilter(tools) {
  if (!tools || typeof tools !== 'object') return undefined;
  const include = names(tools.include), exclude = names(tools.exclude);
  if (include) return name => include.some(rule => rule.test(name));
  if (exclude) return name => !exclude.some(rule => rule.test(name));
  return undefined;
}

async function dotenv(file) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch { return {}; }
  const out = {};
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value) && value.length >= 2) value = value.slice(1, -1);
    out[match[1]] = value;
  }
  return out;
}

async function storedToken(home, server, now) {
  const safe = server.replace(/[^A-Za-z0-9_.-]/g, '_');
  try {
    const token = JSON.parse(await readFile(path.join(home, 'mcp-tokens', safe + '.json'), 'utf8'));
    if (typeof token.access_token !== 'string' || !token.access_token) return undefined;
    if (typeof token.expires_at === 'number' && token.expires_at * 1000 <= now + 30_000) return undefined;
    return `${/^bearer$/i.test(token.token_type ?? '') || !token.token_type ? 'Bearer' : token.token_type} ${token.access_token}`;
  } catch { return undefined; }
}

/** The configured servers in the shape createMcpTools() takes; a server that cannot be used is left out. */
export async function readHermesServers({ home, now = Date.now() } = {}) {
  let parsed;
  try { parsed = parse(await readFile(path.join(home, 'config.yaml'), 'utf8')); } catch { return []; }
  const entries = parsed?.mcp_servers && typeof parsed.mcp_servers === 'object' && !Array.isArray(parsed.mcp_servers) ? Object.entries(parsed.mcp_servers) : [];
  const out = [];
  for (const [name, raw] of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false || raw.enabled === 'false') continue;
    const config = { enabled: true, toolFilter: toolFilter(raw.tools) };
    if (typeof raw.url === 'string') {
      config.url = raw.url; config.headers = { ...(raw.headers && typeof raw.headers === 'object' ? raw.headers : {}) };
      if (raw.auth === 'oauth' && !Object.keys(config.headers).some(key => key.toLowerCase() === 'authorization')) {
        const bearer = await storedToken(home, name, now);
        if (!bearer) continue;
        config.headers.Authorization = bearer;
      }
    } else if (typeof raw.command === 'string') {
      config.command = raw.command; config.args = Array.isArray(raw.args) ? raw.args.map(String) : [];
      config.env = raw.env && typeof raw.env === 'object' ? Object.fromEntries(Object.entries(raw.env).map(([key, value]) => [key, String(value)])) : {};
      if (typeof raw.cwd === 'string') config.cwd = raw.cwd;
    } else continue;
    out.push({ name, config });
  }
  return out;
}

export function createHermesMcpTools({ profile, env = process.env, home = hermesHome(env, profile), idleMs } = {}) {
  const lookup = async name => (await dotenv(path.join(home, '.env')))[name];
  return createMcpTools({ readServers: () => readHermesServers({ home }), env, lookup, ...(idleMs ? { idleMs } : {}) });
}

/** What a connector without MCP servers answers: nothing to list, nothing to call. */
export const noMcpTools = { async list() { return []; }, async call() { throw Error('Dashboard tool not found'); }, async stop() {} };
