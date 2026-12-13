# Hayate clients

[SDK](https://github.com/hayate-agent/sdk) · [Desktop](https://github.com/hayate-agent/desktop) · [Mobile](https://github.com/hayate-agent/mobile)

The WebUI consumes a pinned SDK from the public repository. npm 12 users: `npm ci --allow-remote=root --ignore-scripts`. For browser verification build the WebUI and run `node test/devices.browser.mjs` and `node test/command-browser.mjs`. `node --test test/pairing.integration.mjs` and `HAYATE_PLUGINS_ROOT=../plugins node test/agent-parity.integration.mjs` need a matching sibling Plugins checkout with AgentLink built.

Use a trusted authenticated HTTPS installation with updated Identity and Dashboard API. In **Account → Connected devices → Pair phone** scan the QR with Hayate Mobile and verify the server. The code grants operator access; keep it private. Only the latest code per issuing session is valid, for 60 seconds. Grants are process-local. Refresh to see devices and revoke access. This does not erase already displayed data. Desktop loopback is not a mobile endpoint.
