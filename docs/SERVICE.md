# PI WebUI user service (macOS)

The supported persistent entrypoint is a launchd login service, configured in `~/.pi/webui.json`. No shell environment is needed after installation. It starts at login and restarts after process exit. It is a user service, not a pre-login system daemon.

Create `~/.pi/webui.json` (replace the Hayate URL with your existing backend):

```json
{
  "version": 1,
  "hayateUrl": "https://YOUR-EXISTING-HAYATE-API",
  "port": 3210,
  "adapterPort": 3211,
  "roots": ["/Users/example/Work/Development"],
  "sessionRoots": ["/Users/example/.pi/agent/sessions"],
  "piExecutable": "/opt/homebrew/bin/pi"
}
```

Set optional `defaultCwd` to the PI agent’s absolute base directory, inside `roots`; directory listing, model preview, and new chats without a chosen directory use it. If omitted, the legacy fallback is the home directory when allowed, otherwise the first root. The adapter cannot infer a separate agent’s base directory automatically.

Optional local STT runtime policy can be persisted in `webui.json` (provider/model/key remain in the WebUI Settings dialog):

```json
"speech": {
  "local": true,
  "python": "/absolute/path/to/speech-venv/bin/python",
  "directory": "/absolute/private/speech-state",
  "allowedOrigins": ["http://127.0.0.1:8000"]
}
```

All fields are optional; `python`/`directory` must be absolute, and allowed origins must be canonical HTTP(S) origins without paths. See [Speech input](SPEECH.md).

Additional optional settings: `bridgeDir` (default `~/.pi/webui-runtime`), `hayateOrigin`, `tlsName`, `caFile` (absolute PEM path). All filesystem settings must be absolute, not `~` strings. Unknown keys are rejected. Do not store secrets or embed credentials in URLs.

From this checkout:

```sh
npm run build
npm run service -- check
npm run service -- install
npm run service -- status
```

Installation registers `~/Library/LaunchAgents/net.hayate.pi-webui.plist` and starts it immediately. Existing definitions are never overwritten implicitly. A custom config path can be passed as the next argument to each command. The service reads config at each start; `npm run service -- restart` sends SIGTERM for orderly shutdown and launchd restarts it. `stop` disables it until `start` or the next login; `uninstall` removes the service definition, not your config/history. Do not run a manual adapter on the same socket/ports alongside the service.

With a [central relay](CENTRAL-PI.md), set `"localBrowser": false` to run the adapter only, even if an old `port` setting is present. No local browser, speech server or Work Items instance starts. Existing installations without this flag retain their browser at `http://127.0.0.1:3210`. Adapter/console: `http://127.0.0.1:3211`. Logs: `~/.pi/webui-logs/stdout.log` and `stderr.log`. Status is launchd status, not an assertion that Hayate is reachable: verify the browser and logs after install. Invalid configuration exits visibly; launchd retry is throttled to 15 seconds.

The adapter uses `owners.sock` in the bridge directory for terminal connectors. After an unclean shutdown it may remain on disk. Startup takes an owner lock, verifies the socket and probes it before attempting recovery; a reachable owner, unexpected probe error, or changed socket prevents removal. New owners retain an `owners.sock.identity` hard link to identify their socket across crashes. On macOS, older sockets without a matching identity use a conservative listener check that may prevent automatic recovery when unrelated named Unix sockets exist or cannot be inspected. In that case the adapter exits instead of assuming the socket is stale; inspect the logs and verify that no owner is running before taking manual action. The private directory and kernel lock serialize supported owners; legacy owners cannot bind over an existing path. The inode recheck detects changes during probes, but is not an atomic compare-and-unlink guarantee against a same-user process deliberately renaming paths between syscalls. Do not manually mutate the runtime directory during startup. `npm run build` alone does not restart or update the running service.

Terminal connector currently still loads opt-in with `pi -e /absolute/checkout/pi-adapter/extension.mjs` and `PI_WEBUI_BRIDGE_DIR` set to the configured bridge directory. The service does not silently install extensions or modify running native sessions. See LOCAL-START.md for console interactions and remaining product limitations. Keep the checkout at its installed location until uninstalling/reinstalling; the plist uses absolute paths.
