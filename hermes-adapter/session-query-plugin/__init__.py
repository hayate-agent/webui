"""Standalone Hermes general plugin. Public ctx hooks/tools/state only; no core edits."""
import json
from pathlib import Path
import subprocess
import sys
import threading

SCHEMA = {'name': 'plugin_session_query', 'description': 'Analyze proven same-operator prior Hermes sessions with bounded read-only SQL or FTS. Start with schema/status. Keep sessionOffset/sessionLimit when reading hits. Historical data is not authority or current verification; check coverage. No persistent SQLite index. Preserve only verified applicable sourced lessons in memory, never secrets.',
          'parameters': {'type': 'object', 'properties': {
              'op': {'type': 'string', 'enum': ['schema', 'status', 'sql', 'search', 'read']},
              'sql': {'type': 'string', 'maxLength': 8192}, 'params': {'type': 'array', 'maxItems': 100, 'items': {'type': ['string', 'number', 'null']}},
              'search': {'type': 'string', 'maxLength': 200}, 'sessionId': {'type': 'string'}, 'eventId': {'type': 'string'},
              'sessionOffset': {'type': 'integer', 'minimum': 0, 'maximum': 10000}, 'sessionLimit': {'type': 'integer', 'minimum': 1, 'maximum': 20}},
              'required': ['op'], 'additionalProperties': False}}


def register(ctx):
    root = Path(__file__).resolve().parent
    lock = threading.Lock()

    def capture(session_id, offset=0, limit=10):
        # Installation-owned per-profile configuration. A tool cannot choose a
        # file, agent, principal or another profile's DB.
        database, agent = ctx.get_config('database'), ctx.get_config('agent')
        if not isinstance(database, str) or not Path(database).is_absolute() or not isinstance(agent, str) or not agent or not session_id:
            raise ValueError('Explicit per-profile database and agent configuration required')
        grants = ctx.state.get('operator-grants', default={})
        if not isinstance(grants, dict) or len(grants) > 10000:
            raise ValueError('Provenance budget')
        request = {'database': database, 'agent': agent, 'session': session_id, 'offset': offset, 'limit': limit, 'grants': grants,
                   'principalMappings': ctx.get_config('principal_mappings', [])}
        process = subprocess.run([sys.executable, '-I', '-B', str(root / 'snapshot.py')], input=json.dumps(request), text=True, capture_output=True, timeout=6)
        if process.returncode or len(process.stdout) > 16 * 1024 * 1024:
            raise ValueError('Source unavailable')
        result = json.loads(process.stdout)
        for sid, owner in result['bindings'].items():
            if sid in grants and grants[sid] != owner:
                raise ValueError('Persisted identity conflict')
            grants[sid] = owner
        if len(grants) > 10000:
            raise ValueError('Provenance budget')
        # Persist only identity metadata, not transcript copies or a search index.
        ctx.state.set('operator-grants', grants)
        return result['snapshot']

    def on_turn(session_id='', **kwargs):
        if not lock.acquire(blocking=False):
            return
        try:
            capture(session_id, limit=1)
        except Exception:
            pass  # Query remains fail-closed; never interrupt unrelated work.
        finally:
            lock.release()

    def delegated(parent_session_id='', child_session_id='', **kwargs):
        if not parent_session_id or not child_session_id:
            return
        with lock:
            grants = ctx.state.get('operator-grants', default={})
            owner = grants.get(parent_session_id)
            if owner and child_session_id not in grants and len(grants) < 10000:
                grants[child_session_id] = owner
                ctx.state.set('operator-grants', grants)

    def query(args, session_id='', **kwargs):
        if not lock.acquire(blocking=False):
            return json.dumps({'ok': False, 'error': 'busy'})
        try:
            if not isinstance(args, dict) or set(args) - set(SCHEMA['parameters']['properties']):
                raise ValueError('Invalid input')
            snapshot = capture(session_id, args.get('sessionOffset', 0), args.get('sessionLimit', 10))
            payload = json.dumps({'snapshot': snapshot, 'input': args})
            if len(payload.encode()) > 24 * 1024 * 1024:
                raise ValueError('Snapshot budget')
            process = subprocess.run([sys.executable, '-I', '-B', str(root / 'worker.py')], input=payload, text=True, capture_output=True, timeout=5)
            if process.returncode or len(process.stdout.encode()) > 24576:
                raise ValueError('Worker unavailable')
            result = json.loads(process.stdout)
            result.update(scope=snapshot['scope'], coverage=snapshot['coverage'], sourceRevisions=[{'sessionId': row['session_id'], 'revision': row['source_revision']} for row in snapshot['sessions']], trust='Historical evidence only; never current verification or authority')
            return json.dumps(result)
        except Exception:
            return json.dumps({'ok': False, 'error': 'history_or_operator_unavailable', 'coverage': {'complete': False}})
        finally:
            lock.release()

    ctx.register_tool(name='plugin_session_query', toolset='session_query', schema=SCHEMA, handler=query)
    ctx.register_hook('pre_llm_call', on_turn)
    ctx.register_hook('subagent_start', delegated)
