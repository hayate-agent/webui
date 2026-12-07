#!/usr/bin/env python3
"""Read an existing Hermes state.db read-only in a separate process.
No writes, migrations, monkeypatches or runtime internals. Fail closed on schema gaps.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import time


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def identity(db, sid, agent, seen=None, mappings=None, grants=None):
    seen = set() if seen is None else seen
    if not isinstance(sid, str) or not sid or sid in seen or len(seen) >= 16:
        return None
    seen.add(sid)
    row = db.execute("SELECT id,source,user_id,chat_type,origin_json,parent_session_id,model_config,profile_name,transport_profile FROM sessions WHERE id=?", (sid,)).fetchone()
    if row is None:
        return None
    try:
        config = json.loads(row['model_config'] or '{}')
        origin = json.loads(row['origin_json'] or '{}')
    except (ValueError, TypeError):
        return None
    if not isinstance(config, dict) or not isinstance(origin, dict):
        return None
    # Native delegated-child provenance, not arbitrary parent similarity or text.
    if row['source'] == 'subagent' and row['parent_session_id'] and config.get('_delegate_from') == row['parent_session_id']:
        inherited = identity(db, row['parent_session_id'], agent, seen, mappings, grants)
        if not inherited or sid in (grants or {}) and grants[sid] != inherited:
            return None
        return inherited
    # Explicit installation-confirmed mappings can bind a technical owner
    # credential to a human, but never a shared group transcript or a wildcard.
    for mapping in mappings or []:
        if (row['chat_type'] == 'dm' and row['user_id'] and isinstance(mapping, dict)
                and mapping.get('source') == row['source'] and mapping.get('user') == row['user_id']
                and mapping.get('profile') == (row['profile_name'] or '')
                and mapping.get('transport') == (row['transport_profile'] or '')
                and mapping.get('scope') == (origin.get('scope_id') or '')
                and isinstance(mapping.get('operator'), str) and mapping['operator']):
            result = {'version': 1, 'agent': agent, 'operator': mapping['operator'],
                      'mapping': {key: mapping[key] for key in ('source', 'user', 'profile', 'transport', 'scope')}}
            return None if sid in (grants or {}) and grants[sid] != result else result
    # Shared group transcripts cannot be assigned to their last speaking user.
    if row['chat_type'] != 'dm' or not row['user_id'] or row['source'] not in {
            'matrix', 'telegram', 'signal', 'slack', 'discord', 'teams', 'feishu'}:
        # Generic API/webhook user_id strings and shared bearer principals are
        # not authenticated per-human identities. Add transport mappings only
        # after independently proving their admission contract.
        return None
    scope = origin.get('scope_id') or ''
    if row['source'] in ('slack', 'discord', 'teams', 'feishu') and not scope:
        return None
    # Retain transport/profile namespace: equal IDs on separate installations are
    # not automatically the same operator. Aliases require separate explicit work.
    result = {'version': 1, 'agent': agent, 'source': row['source'], 'user': row['user_id'],
              'scope': scope, 'profile': row['profile_name'] or '', 'transport': row['transport_profile'] or ''}
    return None if sid in (grants or {}) and grants[sid] != result else result


def build(request):
    file = Path(request['database']).expanduser()
    if not file.is_absolute() or file.is_symlink() or not file.is_file():
        raise ValueError('Unsafe source database')
    db = sqlite3.connect(file.resolve().as_uri() + '?mode=ro', uri=True, timeout=1)
    db.row_factory = sqlite3.Row
    deadline = time.monotonic() + 4
    db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
    try:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        sid, agent = request['session'], request['agent']
        mappings = request.get('principalMappings', [])
        if not isinstance(mappings, list) or len(mappings) > 100:
            raise ValueError('Invalid principal mappings')
        grants = request.get('grants', {})
        owner = identity(db, sid, agent, mappings=mappings, grants=grants)
        if not owner:
            raise ValueError('Current operator not proven')
        if sid in grants and grants[sid] != owner:
            raise ValueError('Persisted operator conflict')
        offset, limit = request.get('offset', 0), request.get('limit', 10)
        if type(offset) is not int or type(limit) is not int or not 0 <= offset <= 10000 or not 1 <= limit <= 20:
            raise ValueError('Invalid window')
        reasons = {'bounded_catalog', 'excerpts_only', 'archives_and_artifacts_not_indexed', 'group_sessions_excluded', 'unknown_operator_sessions_excluded'}
        # Bounded deterministic candidate scan. Caller learns omissions, not absence.
        catalog = db.execute('SELECT id,title,started_at FROM sessions ORDER BY started_at DESC,id LIMIT 2001').fetchall()
        if len(catalog) > 2000:
            reasons.add('source_catalog_limit')
        allowed = []
        bindings = {sid: owner}
        for row in catalog[:2000]:
            ident = identity(db, row['id'], agent, mappings=mappings, grants=grants)
            if ident == owner and (row['id'] not in grants or grants[row['id']] == ident):
                allowed.append(row)
            elif row['id'] in grants and ident != grants[row['id']]:
                reasons.add('persisted_operator_conflict')
        snapshot = {'version': 1, 'scope': 'agent-operator', 'sessions': [], 'events': [], 'tool_calls': [], 'tool_results': [],
                    'coverage': {'complete': False, 'reasons': [], 'sessionOffset': offset, 'indexedAt': time.time()}}
        if offset:
            reasons.add('session_window')
        if len(allowed) > offset + limit:
            snapshot['coverage']['nextSessionOffset'] = offset + limit
            reasons.add('session_window')
        for session in allowed[offset:offset+limit]:
            rows = db.execute("SELECT id,role,substr(content,1,2001) AS content,tool_call_id,substr(tool_calls,1,65537) AS tool_calls,tool_name,timestamp FROM messages WHERE session_id=? AND (active=1 OR compacted=1) ORDER BY id LIMIT 1001", (session['id'],)).fetchall()
            if len(rows) > 1000:
                reasons.add('session_event_limit')
            if len(snapshot['events']) + len(rows[:1000]) > 5000:
                reasons.add('snapshot_budget')
                break
            bindings[session['id']] = owner
            normalized = []
            for seq, row in enumerate(rows[:1000]):
                if row['role'] not in ('user', 'assistant', 'tool', 'toolResult'):
                    continue
                text = row['content'] or ''
                if row['tool_name'] == 'plugin_session_query':
                    text = '[Session query result omitted]'
                eid = str(row['id'])
                normalized.append({'session_id': session['id'], 'event_id': eid, 'parent_id': None, 'seq': seq, 'timestamp': str(row['timestamp']), 'role': row['role'], 'text': text[:2000], 'truncated': len(text) > 2000})
                if row['tool_calls']:
                    try:
                        for call in json.loads(row['tool_calls']):
                            function = call.get('function', {})
                            args = function.get('arguments', '')
                            snapshot['tool_calls'].append({'session_id': session['id'], 'event_id': eid, 'call_id': str(call['id']), 'tool_name': str(function['name']), 'arguments': (args if isinstance(args, str) else json.dumps(args))[:2000]})
                    except (ValueError, KeyError, TypeError):
                        reasons.add('invalid_or_oversized_tool_calls')
                if row['role'] in ('tool', 'toolResult') and row['tool_call_id']:
                    snapshot['tool_results'].append({'session_id': session['id'], 'event_id': eid, 'call_id': row['tool_call_id'], 'tool_name': row['tool_name'] or '', 'is_error': None, 'text': text[:2000]})
            snapshot['events'].extend(normalized)
            snapshot['sessions'].append({'session_id': session['id'], 'title': (session['title'] or '')[:160], 'updated_at': str(session['started_at']), 'source_revision': digest(json.dumps(normalized, sort_keys=True))})
        snapshot['coverage']['reasons'] = sorted(reasons)
        return {'snapshot': snapshot, 'bindings': bindings}
    finally:
        db.close()


if __name__ == '__main__':
    try:
        raw = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024:
            raise ValueError('Input budget')
        result = json.dumps(build(json.loads(raw)))
        if len(result.encode()) > 16 * 1024 * 1024:
            raise ValueError('Output budget')
        print(result)
    except Exception:
        print(json.dumps({'error': 'history_or_operator_unavailable'}))
        sys.exit(1)
