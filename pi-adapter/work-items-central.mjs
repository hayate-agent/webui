// AgentLink extension `work-items-central` of the PI and Hermes connectors (feature work-items-central-v1): the WebUI that
// owns central Work Items hands the connector a single-use enrollment code; the connector redeems it at that WebUI and
// adds one MCP server per WebUI (`work-items-<connection>`) to the host's own MCP configuration. Hermes and PI then call the
// same tools as every Hayate agent - without a Work Items plugin of their own.
import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';

export const CENTRAL_FEATURE = 'work-items-central-v1';
export const serverName = connection => `work-items-${connection}`;
const CONNECTION = /^webui-[0-9a-f]{16}$/;
const ENROLL_PATH = '/api/work-items/v1/enroll', MCP_PATH = '/api/work-items/v1/mcp';
const loopback = host => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

async function atomicWrite(file, text) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const mode = await stat(file).then(info => info.mode & 0o777, () => 0o600);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, text, { mode: mode & 0o600 || 0o600 });
  await rename(temporary, file);
}

/** PI: `mcpServers` in ~/.pi/agent/mcp.json (the file pi-adapter/mcp-tools.mjs and PI's MCP support read). */
export const jsonServers = file => ({
  async list() { try { return Object.keys(JSON.parse(await readFile(file, 'utf8')).mcpServers ?? {}); } catch { return []; } },
  async set(name, entry) {
    let config = {};
    try { config = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw Error('MCP configuration is not valid JSON; not changed'); }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('MCP configuration is not an object; not changed');
    config.mcpServers = { ...(config.mcpServers ?? {}), [name]: entry };
    await atomicWrite(file, JSON.stringify(config, null, 2) + '\n');
  },
});
/** Hermes: `mcp_servers` in the profile's config.yaml (comments and other entries are kept). */
export const yamlServers = file => ({
  async list() { try { return Object.keys(parseDocument(await readFile(file, 'utf8')).toJSON()?.mcp_servers ?? {}); } catch { return []; } },
  async set(name, entry) {
    let text = '';
    try { text = await readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const document = parseDocument(text);
    if (document.errors.length) throw Error('Hermes config.yaml is not valid; not changed');
    document.setIn(['mcp_servers', name], document.createNode(entry));
    await atomicWrite(file, document.toString());
  },
});

/**
 * @param servers  jsonServers(file) | yamlServers(file)
 * @returns handle(input) for `{ action: 'work-items-central', operation: 'status' | 'connect', ... }` over AgentLink
 */
export function centralWorkItemsConnector({ servers, fetchImpl = fetch }) {
  return async function handle(input) {
    if (input.operation === 'status') return { feature: CENTRAL_FEATURE, servers: (await servers.list()).filter(name => /^work-items-webui-[0-9a-f]{16}$/.test(name)) };
    if (input.operation !== 'connect') throw Error('Invalid Work Items operation');
    const { endpoint, code, connection } = input;
    let url;
    try { url = new URL(endpoint); } catch { throw Error('Invalid Work Items endpoint'); }
    if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback(url.hostname)) || url.username || url.password || url.search || url.hash || url.pathname !== ENROLL_PATH
      || typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code) || typeof connection !== 'string' || !CONNECTION.test(connection)) throw Error('Invalid Work Items enrollment');
    const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(15000) });
    const text = (await response.text()).slice(0, 8192);
    if (!response.ok) throw Error(`Work Items enrollment refused (HTTP ${response.status})`);
    let grant; try { grant = JSON.parse(text); } catch { throw Error('Invalid Work Items enrollment response'); }
    const mcp = (() => { try { return new URL(grant.mcpUrl); } catch { return undefined; } })();
    // The grant must belong to exactly the WebUI that sent the code: same origin, same connection.
    if (grant.connection !== connection || typeof grant.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(grant.token) || !mcp || mcp.origin !== url.origin || mcp.pathname !== MCP_PATH) throw Error('Invalid Work Items enrollment response');
    const name = serverName(connection);
    await servers.set(name, { url: mcp.href, headers: { Authorization: `Bearer ${grant.token}` } });
    return { connected: true, server: name, connection, expiresAt: grant.expiresAt };
  };
}
