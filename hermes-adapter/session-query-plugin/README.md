# Hermes operator-scoped Session Query

Standalone general plugin using supported `register(ctx)` tools/hooks/state.
Install from the public `hayate-agent/webui` repository's
`hermes-adapter/session-query-plugin` directory into the profile's plugins directory.
No Hermes source modification, monkeypatch or private method interception.

## Explicit per-profile setup

```yaml
plugins:
  entries:
    hayate-session-query:
      enabled: true
      settings:
        agent: kalliope
        database: /absolute/path/to/this-profile/state.db
```

Enable the `session_query` toolset alongside memory in that profile's toolsets.
This plugin never accepts a database/profile/operator in model arguments. Configure
only the current profile's existing native SessionDB, never another profile's DB.
Python 3.11+ with SQLite FTS5 required. No extra persistent SQLite database is made.

## Provenance and boundaries

The existing native SessionDB remains source of truth. A separate bounded read-only
process takes a consistent native transaction and sends normalized authorized
rows to an isolated in-memory SQL/FTS worker. Operator provenance is persisted via
`ctx.state`, not embedded in prompt prose or guessed from paths.

The initial supported multi-operator surfaces are authenticated native messaging
DMs: Matrix, Telegram, Signal, Slack, Discord, Teams, Feishu. The identity tuple
includes agent, source, native user_id, scope_id, profile_name and transport_profile.
Scoped IDs without their required workspace/guild scope are unproven. Old records
with this routing provenance can be adopted; unknown records are excluded, not
blanket-assigned to the installation owner. Shared group sessions are excluded:
last speaker is not sole owner of a whole transcript.

Native delegated children inherit only through the persisted `parent_session_id`
plus `_delegate_from` marker with `source=subagent`; `subagent_start` also durably
copies already-established parent provenance. Cycles, missing parents and conflicts
fail closed. Current session identity must be proven, even when querying by a known
historical session ID. No post-auth status is inferred from `pre_gateway_dispatch`,
which fires BEFORE authorization.

Generic API/WebUI/shared bearer principals are NOT automatically human identities.
For an operator-confirmed owner credential the installation may provide exact
`principal_mappings` (no wildcard or group grant):

```yaml
principal_mappings:
  - source: hayate_webui
    user: hayate-webui-owner
    profile: actual-native-profile-name
    transport: actual-native-transport-profile
    scope: ''
    operator: karsten
```

This mapping is an explicit assertion that this particular credential/surface is
exclusive to that operator. Verify the persisted native namespace fields first.
Do not apply it to a shared bearer or trust a client-supplied user name. Other
profiles/operators remain separate. Existing grants are not silently relabelled
when a mapping changes. Local CLI sessions without native provenance are excluded.
Native discovery validation passes, but public publication and live proofs remain
unfinished; fixture tests are not productive Kalliope/Känguru acceptance.

## Query behavior

`plugin_session_query`: schema/status/sql/search/read; same normalized tables and
sandbox as Hayate. Selected 1–20 sessions per window, 2000-session catalog, 1000
messages per session, 5000 events/snapshot, 2000-character excerpts, bounded source
transaction and subprocess timeouts. Coverage explicitly excludes unknown/group
sessions and artifacts, and never claims complete history. Tool results of this
query are not indexed recursively; private reasoning is not selected.

`node --test test/hermes-session-query.test.mjs` verifies operator separation,
historical SQL/FTS, native delegation lineage, persisted conflicts, malformed
metadata isolation, no source modification and no additional database index.
Public publication, native discovery validation and live acceptance are separate
remaining delivery steps, not implied by fixture tests.
