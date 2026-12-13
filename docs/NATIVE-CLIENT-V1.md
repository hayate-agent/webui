# Hayate native client contract v1

Use the canonical public gateway origin over HTTPS (the same address as the
WebUI). Native apps use their platform HTTP/WebSocket client, not a cross-origin
WebView. This document versions the client contract, not every existing URL:
introduce a new contract version for breaking changes instead of moving the
current browser endpoints. Additive response fields and unknown event types
must not break v1 clients.

## Sign-in and session

- **Discover:** `GET /api/auth` → `{required, authenticated, methods, nativeOidc?}`.
  Offer native SSO only when `nativeOidc === true`. A password-capable installation
  also supports `POST /api/auth/login` with JSON `{username,password}` and the
  mutation headers below. Capabilities and available agents vary by installation.
- **Start SSO:** Generate a cryptographically random app `state` and PKCE
  verifier (43–128 RFC 7636 characters). Compute the unpadded base64url SHA-256
  challenge. Open `/api/auth/native/start` in the system browser with query fields
  `redirect_uri`, `code_challenge`, `code_challenge_method=S256`, and `state`.
  The URI must match an Identity allowlist entry exactly; prefer a platform-claimed
  HTTPS link, otherwise use a registered reverse-domain private scheme or a
  configured fixed loopback port on desktop. The OIDC provider callback remains
  `/api/auth/oidc/callback` on the gateway; apps do not talk to the provider directly.
- **Return and exchange:** Accept only a return to the expected URI with the app's
  own still-pending state. The callback carries `code` and `state`, or `error`
  and `state`. Redeem the code within 60 seconds with JSON
  `{code, code_verifier, redirect_uri}` via `POST /api/auth/native/token`, without
  cookies, `Origin`, or `X-Hayate-WebUI`. Success is 200 with JSON
  `{authenticated:true, principal, expiresAt}` and a new `__Host-hayate_operator`
  session cookie. The opaque grant is single-use; on 401 or an uncertain exchange,
  restart sign-in rather than reusing it. On transport errors, never log secrets,
  provider callback queries, grants, or session headers.
- **Storage:** Keep attempt state and the verifier short-lived, only in app memory
  unless recovery is explicitly needed. Keep the cookie scoped to the issuing
  HTTPS origin. Use iOS/macOS Keychain, Android Keystore-backed encrypted storage,
  Windows Credential Manager/DPAPI, or the Linux Secret Service for persistence.
  If protected storage is unavailable, use an in-memory jar and sign in again on
  launch. Do not copy cookies from the system browser or persist the provider's
  tokens; neither is needed. The app owns this storage, not the gateway.
- **Use and logout:** Send the session cookie with requests, apply new `Set-Cookie`
  values, and use `GET /api/auth` to recheck sign-in. Ordinary mutations require
  `Origin: <canonical HTTPS origin>` and `X-Hayate-WebUI: 1` as well as the cookie.
  `POST /api/auth/logout` revokes the session; clear local credentials even if the
  network is unavailable (in that case revocation is not confirmed).

## Workspace transport

| Purpose | Contract |
| --- | --- |
| Available features | `GET /api/workspace/capabilities` and `GET /api/workspace/state`; detect optional features instead of hard-coding the local-agent profile. |
| Local workspace chat | `POST /api/workspace/streams` with JSON `{title,idempotencyKey}`; use a stable UUID. `GET /api/workspace/streams/{id}` reads the conversation. `POST /api/workspace/streams/{id}/messages` with `{id,text}` (stable message UUID) returns `202 Accepted`, not a final answer. Central installs use registered-agent workspace routes instead of assuming a local runtime. |
| SSE | `GET /api/workspace/events?stream={id}` with the session. Use the event-stream IDs for reconnect where supported; after a gap fetch the authoritative resource rather than assuming every change was delivered. |
| WSS | `/api/workspace/live` with subprotocol `hayate.workspace.v1`, the same canonical `Origin`, and cookie. A revision `changed` notification is a signal to resync, not a substitute for chat history. WebSocket commands and HTTP fallback for supported remote operations share one `opId`. |
| Gateway-owned features | `GET /api/webui/speech/v1/settings`, `GET /api/work-items/v1/status`; availability depends on installation. |

Never retry an uncertain productive operation with a fresh ID. Reconnect live
streams with backoff and refresh state after reconnect. Treat 401 as expired or
invalid authentication, 403 as a refused origin or insufficient access, 404 as
an absent resource/feature, 429 as throttling, and 5xx as temporarily unavailable
without assuming a write did not happen.

See [split deployment](SPLIT-DEPLOYMENT.md) for the public routing boundary.
The administration backend must support the native OIDC exchange and have
`oidc.nativeRedirectUris` configured before that method is available.
