import { readFile } from 'node:fs/promises';
import { readListenerTLS, bindListenerLifecycle } from './lifecycle.mjs';
import { createDashboard } from './server.mjs';
import { startCentralWorkItems, defaultDataDirectory } from './work-items/index.mjs';
import { startMachineSync } from './work-items/sync.mjs';
import { workItemsSetup } from './work-items/http.mjs';
const origin = process.env.HAYATE_DASHBOARD_ORIGIN ?? 'http://127.0.0.1:3210';
const upstream = process.env.HAYATE_AGENT_URL;
if (!upstream) throw Error('Set HAYATE_AGENT_URL to the existing agent API origin');
const mode = process.env.HAYATE_WEBUI_MODE ?? 'combined';
if (!['combined', 'api-only'].includes(mode)) throw Error('HAYATE_WEBUI_MODE must be combined or api-only');
const tls = await readListenerTLS(origin);
// Central Work Items in this backend's data directory (HAYATE_WEBUI_DATA_DIR); HAYATE_WORK_ITEMS=0 turns them off.
const workItems = process.env.HAYATE_WORK_ITEMS === '0' ? undefined : await startCentralWorkItems({ id: process.env.HAYATE_WEBUI_INSTANCE_ID, label: process.env.HAYATE_WEBUI_NAME || new URL(origin).host });
if (workItems?.service && process.env.HAYATE_PROJECT_ADDON) {
  const {loadProjectAddon}=await import('./work-items/addon.mjs');
  workItems.addon=await loadProjectAddon({service:workItems.service,directory:defaultDataDirectory(),entry:process.env.HAYATE_PROJECT_ADDON,config:process.env.HAYATE_PROJECT_ADDON_CONFIG});
}
const setup = workItems?.service && workItemsSetup({ service: workItems.service, origin });
const grantFile = process.env.HAYATE_WORK_ITEMS_MACHINE_GRANT_FILE;
const ca = process.env.HAYATE_AGENT_CA_FILE ? await readFile(process.env.HAYATE_AGENT_CA_FILE) : undefined;
const dashboard = await createDashboard({ origin, upstream, tls, mode, piUpstream: process.env.PI_WEBUI_ADAPTER_URL, workItems: workItems && { ...workItems, setup, machineSync: Boolean(setup && grantFile) },
  host: process.env.HAYATE_DASHBOARD_HOST ?? '127.0.0.1',
  upstreamServername: process.env.HAYATE_AGENT_TLS_NAME,
  upstreamOrigin: process.env.HAYATE_AGENT_ORIGIN,
  port: process.env.HAYATE_DASHBOARD_PORT ? Number(process.env.HAYATE_DASHBOARD_PORT) : undefined,
  ca,
});
console.log('Hayate dashboard listening at ' + origin + ' (' + mode + ')');
// Server-side Work Items roster/setup/delivery with this WebUI's own machine grant (issued by the operator on the agent
// API, POST /api/workspace/work-items/machine-grants). Off unless the grant file is configured; read on every pass.
const agentOrigin = new URL(process.env.HAYATE_AGENT_ORIGIN ?? upstream);
const machineSync = setup && grantFile ? startMachineSync({ service: workItems.service, setup, origin, api: upstream, host: agentOrigin.host,
  servername: process.env.HAYATE_AGENT_TLS_NAME ?? agentOrigin.hostname, ca,
  token: async () => (await readFile(grantFile, 'utf8')).trim(), log: message => console.error(`[work-items] ${message}`) },
{ intervalMs: Number(process.env.HAYATE_WORK_ITEMS_SYNC_INTERVAL_MS) || 60000 }) : undefined;
bindListenerLifecycle(dashboard, tls, {
  beforeStop: () => machineSync?.stop(),
  afterStop: async () => { try { await workItems?.addon?.stop(); } finally { workItems?.stop(); } },
});
