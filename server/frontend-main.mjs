import { readFile } from 'node:fs/promises';
import { createFrontend } from './frontend.mjs';
import { readListenerTLS, bindListenerLifecycle } from './lifecycle.mjs';

const origin = process.env.HAYATE_DASHBOARD_ORIGIN ?? 'http://127.0.0.1:3210';
const tls = await readListenerTLS(origin);
const frontend = await createFrontend({ origin, tls, gateway: process.env.HAYATE_WEBUI_GATEWAY_URL,
  host: process.env.HAYATE_DASHBOARD_HOST ?? '127.0.0.1',
  port: process.env.HAYATE_DASHBOARD_PORT ? Number(process.env.HAYATE_DASHBOARD_PORT) : undefined,
  ca: process.env.HAYATE_WEBUI_GATEWAY_CA_FILE ? await readFile(process.env.HAYATE_WEBUI_GATEWAY_CA_FILE) : undefined,
});
console.log('Hayate WebUI frontend listening at ' + origin);
bindListenerLifecycle(frontend, tls);
