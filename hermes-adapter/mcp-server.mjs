import { request } from 'node:http';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { hermesHome } from './mcp-config.mjs';
import { centralWorkItemsConnector, yamlServers, CENTRAL_FEATURE } from '../pi-adapter/work-items-central.mjs';

const FEATURE = 'hermes-mcp-server-v1';
const operations = new Set(['status', 'enable', 'disable', 'setup']);

function socketRequest(socketPath, action) {
 return new Promise((resolve, reject) => {
  const req = request({ socketPath, path: '/' + action, method: action === 'status' ? 'GET' : 'POST', agent: false }, res => {
   const chunks = []; let size = 0;
   res.on('data', chunk => { size += chunk.length; if (size > 4096) req.destroy(Error('Invalid MCP owner response')); else chunks.push(chunk); });
   res.on('error', reject);
   res.on('end', () => {
    try {
     const value = JSON.parse(Buffer.concat(chunks).toString());
     if (action === 'setup' && res.statusCode === 201) {
      const url = new URL(value.url);
      if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) || url.username || url.password || url.hash || url.pathname !== '/hayate-oauth/account' || !/^\?ticket=[A-Za-z0-9_-]{43}$/.test(url.search)) throw Error('Invalid setup URL');
      resolve({ url: url.href });
     } else if (action !== 'setup' && res.statusCode === 200 && typeof value.enabled === 'boolean' && typeof value.accountSetup === 'boolean') {
      resolve({ enabled: value.enabled, accountSetup: value.accountSetup });
     } else if (res.statusCode === 429) reject(Error('Too many setup links pending. Wait for them to expire and retry.'));
     else if (res.statusCode === 409) reject(Error('This profile does not use bundled account setup. Manage sign-in at its OAuth provider.'));
     else reject(Error('Hermes MCP owner operation failed.'));
    } catch { reject(Error('Invalid Hermes MCP owner response.')); }
   });
  });
  const deadline = setTimeout(() => req.destroy(Error('Hermes MCP owner operation timed out. Check status before retrying.')), 5000);
  req.once('close', () => clearTimeout(deadline));
  req.on('error', reject);
  req.end();
 });
}

export function withMcpServerControls(service, { profile, env = process.env, workItemsCentral }) {
 // Hermes resolves the explicit default profile to the root, not profiles/default.
 const home = hermesHome(env, profile === 'default' ? undefined : profile);
 const directory = path.join(home, 'mcp-gateway');
 workItemsCentral ??= centralWorkItemsConnector({ servers: yamlServers(path.join(home, 'config.yaml')) });
 const socketPath = path.join(directory, 'owner.sock');
 const privateOwnerSocket = async () => {
  const [dir, socket] = await Promise.all([lstat(directory), lstat(socketPath)]);
  if (!dir.isDirectory() || !socket.isSocket() || [dir, socket].some(entry => entry.uid !== process.getuid() || (entry.mode & 0o077))) throw Error('Private Hermes MCP owner socket required.');
 };
 return { ...service, async dispatch(capability, input, id) {
  if (input?.action === 'hermes-mcp-server') {
   const op = input.operation;
   if (!operations.has(op) || capability !== (op === 'status' ? 'streams' : 'messages')) throw Error('Invalid Hermes MCP owner operation.');
   try { await privateOwnerSocket(); } catch { throw Error('Hermes MCP owner control is unavailable for this profile.'); }
   return socketRequest(socketPath, op);
  }
  // Central Work Items of the dashboard's WebUI: one MCP server per WebUI in this profile's config.yaml (mcp_servers).
  if (input?.action === 'work-items-central') {
   if (capability !== 'messages') throw Error('Invalid Work Items operation');
   return workItemsCentral(input);
  }
  const result = await service.dispatch(capability, input, id);
  if (Array.isArray(result?.features)) {
   const features = [...result.features, CENTRAL_FEATURE];
   try { await privateOwnerSocket(); return { ...result, features: [...features, FEATURE] }; } catch { /* Older or unprovisioned profile. */ }
   return { ...result, features };
  }
  return result;
 } };
}
