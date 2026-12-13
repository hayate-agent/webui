# Updates & Changelog

Open **Workspace settings → Updates & Changelog** to see the running WebUI build,
Hayate agent installations and, in a split deployment, the dashboard gateway's
own plugin version. The notice shows new activations since that operator's first
observation of each installation. **Later** acknowledges the visible changes
without deleting the history. No agent update reloads or changes the chat.
A newer WebUI has a separate **Reload now** action; the tab still runs the old
code until then. An unreachable agent cannot announce an update.

## Deployment and diagnostics

- Deploy compatible Core and Plugins on the managed agent, and compatible Plugins
  and WebUI at the dashboard. Old/mixed peers without the read capability are
  safe to keep connected. Pi and Hermes do not report Hayate Core/plugin versions.
- The Core runtime writes its last successful build and activation history under
  its Home at `runtime-version-history.json`. The independent dashboard API keeps
  gateway history and per-operator acknowledgements under `webui/` in its Home.
  Preserve these state volumes across restarts. No activation is inferred from a
  prepared native selection, Git tag, or staged overlay.
- The operator-only peer read is advertised as `runtime-versions-v1`. It uses
  the same local operator or explicitly opted-in outbound relay scope as other
  installation-level reads; an inbound shared-project peer cannot read it.
- The Forgejo build pipelines and public WebUI tag pipeline attach revision-bound
  comparison notes. The native updater compares admitted public sources and uses
  only matching reviewed metadata for other sources. It never uses private Git
  history as a fallback.
  On runtimes that predate release metadata, the detail view explicitly reports
  that a changelog is unavailable. The comparison can be bounded to the target
  build when the exact earlier version is outside the packaged range; the UI
  labels that instead of presenting it as a complete cumulative changelog.

Use a normal controlled activation for a local and an outbound-connected Hayate
agent. Establish their baselines first, then compare the revision shown in the
new notification with the running build and the active plugin installation. Verify
that a second tab sees the same acknowledgement and still has the history, and
that the frontend update never reloads automatically.
