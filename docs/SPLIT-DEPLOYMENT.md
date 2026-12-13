# Independent WebUI frontend and API gateway

The API gateway is the shared endpoint for Web, Mobile and Desktop. The browser
build no longer has to be installed in the gateway. Both services still use the
same **public HTTPS origin**, e.g. `https://dashboard.example.org`. Keep the
administration/agent API private, as in the combined deployment.

| Service | Docker target | Traffic at the public origin | Persistent state |
| --- | --- | --- | --- |
| API gateway | `gateway` | `/api/*`, including all upgrades | Existing Work Items, instance identity and speech settings |
| Web frontend | `frontend` | `/` and browser assets | None |
| Combined (unchanged default) | `combined` | Both | Existing backend state |

Build the two targets individually, or use matching release tags from
`ghcr.io/hayate-agent/webui-gateway` and `ghcr.io/hayate-agent/webui-frontend`:

```sh
docker build --target gateway -t hayate-webui-gateway:local .
docker build --target frontend -t hayate-webui-frontend:local .
```

The targets have separate entrypoints. The gateway image contains no `dist/public`
and enables `HAYATE_WEBUI_MODE=api-only` by default. With Node directly, set that
variable and run `node server/main.mjs`; no frontend build is required. `/healthz`
returns 204 when the listener is available; requests for frontend files return
404. Use `/api/auth` for an end-to-end upstream probe, not the listener probe.

The frontend serves the output of `npm run build` in `dist/public` via
`node server/frontend-main.mjs`. It does not expose any API, and it preserves the
PWA, service worker, and the frame/CORS policies for the agent sandbox. Set
`HAYATE_WEBUI_GATEWAY_URL` to the fixed, **internal** HTTPS gateway URL if the
installed PWA should continue to reflect the signed-in user's title preference.
The frontend uses the public origin's Host and TLS name on that connection;
set `HAYATE_WEBUI_GATEWAY_CA_FILE` when an additional trusted CA is needed. If the
gateway is not configured or available, the manifest uses the anonymous title.

Both listeners use `HAYATE_DASHBOARD_ORIGIN` (the same value),
`HAYATE_DASHBOARD_HOST` and `HAYATE_DASHBOARD_PORT` (the local bind settings),
`HAYATE_TLS_CERT_FILE` and `HAYATE_TLS_KEY_FILE`. Configure `HAYATE_AGENT_URL` and
its existing TLS settings on the gateway only. Set the exact public Host on
internal readiness probes. Keep direct access to both private listeners limited
to the ingress and, for the gateway, the frontend's manifest request.

## Reverse proxy contract

- Match `/api/` first and forward without stripping it or rewriting its query.
  Everything else goes to the frontend. A path-based edge needs access to HTTP;
  pure TLS passthrough cannot split a single hostname by path.
- Preserve the original Host and canonical `Origin`; do not add permissive CORS
  or rewrite cookies. Use verified TLS to each service, with the public name as
  upstream SNI when using public-origin certificates internally.
- Enable WebSocket upgrade on API routes; stream SSE without buffering or a
  short response deadline. Forward `Last-Event-ID`, redirects and `Set-Cookie`.
  Keep response compression from buffering SSE or recompressing gateway output.
- Keep the OAuth/OIDC public callback URL and both clients' existing relative
  paths. A split is not a change of browser origin or public API hostname.

Verify the split before switching traffic: check `/` and `/sw.js`, a signed-in
manifest read, REST login and logout, a live SSE event, and a WSS revision. For
rollback, direct both route classes to the previous combined image with the same
public origin and backend state. Never run two writers against the same SQLite
state during rollout or rollback unless the existing deployment already supports it.

`npm run build && node --test test/split-runtime.test.mjs` verifies the two real
listener entry points (in-process) and a same-origin HTTP routing fixture.
