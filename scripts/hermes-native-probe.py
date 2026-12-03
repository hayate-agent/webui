#!/usr/bin/env python3
"""Bounded native Hermes host probe, run over SSH stdin. Never prints credentials/history.

Example: ssh -o BatchMode=yes -o StrictHostKeyChecking=yes karsten@HOST \
    python3 - kaenguru < scripts/hermes-native-probe.py
Creates ONE new profile session and one idempotent native run; no existing chat resumes.
The duplicate admission is intentional, with the SAME body/key. Only this test run
may be stopped at the deadline. No retries with new identities, updates or restarts.
"""
import collections
import json
import pathlib
import re
import shlex
import sys
import time
import urllib.error
import urllib.request
import uuid


def main():
    profile = sys.argv[1] if len(sys.argv) == 2 else ''
    if profile not in {'kaenguru', 'kalliope-7-3'}:
        raise ValueError('Explicit authorized Homelab test profile required')
    home = pathlib.Path.home() / '.hermes' / 'profiles' / profile
    key = None
    for line in (home / '.env').read_text().splitlines():
        parts = shlex.split(line, comments=True)
        if parts and parts[0] == 'export':
            parts = parts[1:]
        if parts and parts[0].startswith('API_SERVER_KEY='):
            key = parts[0].split('=', 1)[1]
    if not key or len(key) < 16 or key.startswith(('op://', 'bw://', 'cmd:', '${')):
        raise ValueError('Usable profile-local API key required; value suppressed')
    # The verified kalliope host listener binds its own LAN address, not loopback.
    # This script runs ON that host: credentials never cross the SSH boundary.
    address = '127.0.0.1' if profile == 'kaenguru' else '192.168.1.50'
    base = 'http://' + address + ':8642/p/' + profile
    # No proxies or redirect forwarding of the profile credential.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def request(method, route, body=None, headers=None, raw=False):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(base + route, data=data, method=method, headers={
            'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', **(headers or {})})
        response = opener.open(req, timeout=25)
        if raw:
            return response
        with response:
            content = response.read(2 * 1024 * 1024 + 1)
            if len(content) > 2 * 1024 * 1024:
                raise ValueError('Native response exceeds budget')
            return json.loads(content)

    caps = request('GET', '/v1/capabilities')
    features = caps.get('features', {})
    if not all(features.get(name) for name in ['run_submission', 'run_status', 'run_events_sse', 'run_stop', 'session_resources']):
        raise ValueError('Required native probe capabilities absent')
    if not features.get('runs_idempotency', {}).get('durable'):
        raise ValueError('Durable admission identities required')
    session_id = 'hayate_acceptance_' + uuid.uuid4().hex
    created = request('POST', '/api/sessions', {'id': session_id, 'title': 'Hayate isolated native acceptance ' + session_id[-8:]})
    if created.get('session', {}).get('id') != session_id:
        raise ValueError('Created native session identity mismatch')
    print(json.dumps({'stage': 'session-created', 'profile': profile, 'session_id': session_id}), flush=True)
    admission_id = str(uuid.uuid4())
    body = {'session_id': session_id, 'input': (
        'This is an isolated Hayate WebUI integration acceptance probe, not continuation of other work. '
        'Do not read private files, contact any external people, change files/configuration, or start background work. '
        'If your native tools allow it, record a two-item todo plan for this probe, run exactly one harmless '
        'terminal command printf HAYATE_NATIVE_TOOL_OK, and use your native delegation tool to launch two '
        'small subagents: one computes 2+3 mentally, the other computes 3+4 mentally. '
        'Each child must use no tools and finish immediately. Mark only genuinely finished todos complete. '
        'If a capability is unavailable, state that rather than simulate tools or delegates. '
        'Then finish with the exact marker HAYATE_NATIVE_ACCEPTANCE_OK. Do nothing else.'
    )}
    receipt = request('POST', '/v1/runs', body, {'Idempotency-Key': admission_id})
    run_id = receipt.get('run_id', '')
    if not re.fullmatch(r'run_[a-f0-9]{32}', run_id):
        raise ValueError('Native run identity invalid; inspect created test session')
    print(json.dumps({'stage': 'admitted', 'session_id': session_id, 'run_id': run_id}), flush=True)
    duplicate = request('POST', '/v1/runs', body, {'Idempotency-Key': admission_id})
    if duplicate.get('run_id') != run_id or duplicate.get('replayed') is not True:
        raise ValueError('Native duplicate receipt did not confirm same run')
    print(json.dumps({'stage': 'deduplication-confirmed', 'same_run': True}), flush=True)
    counts = collections.Counter()
    children = set()
    deadline = time.monotonic() + 105
    terminal = None
    try:
        with request('GET', '/v1/runs/' + run_id + '/events', raw=True) as response:
            while time.monotonic() < deadline:
                line = response.readline(262145)
                if len(line) > 262144:
                    raise ValueError('Native event exceeds budget')
                if not line:
                    break
                if not line.startswith(b'data:'):
                    continue
                event = json.loads(line[5:])
                name = str(event.get('event', ''))
                counts[name] += 1
                child_id = event.get('subagent_id')
                if isinstance(child_id, str):
                    children.add(child_id)
                if name.startswith('subagent.') or name.startswith('tool.'):
                    print(json.dumps({'stage': 'observation', 'event': name, 'seq': event.get('seq'),
                                      'child_id': child_id, 'tool': event.get('tool')}), flush=True)
                if name in {'run.completed', 'run.failed', 'run.cancelled'}:
                    terminal = name
                    break
    except (TimeoutError, OSError):
        print(json.dumps({'stage': 'stream-interrupted', 'outcome': 'requires-status-read'}), flush=True)
    status = request('GET', '/v1/runs/' + run_id)
    stopped = False
    if status.get('status') not in {'completed', 'failed', 'cancelled', 'interrupted', 'unknown', 'abandoned'}:
        request('POST', '/v1/runs/' + run_id + '/stop', {})
        stopped = True
        status = request('GET', '/v1/runs/' + run_id)
    history = request('GET', '/api/sessions/' + session_id + '/messages?order=latest&limit=40')
    rows = history.get('data', [])
    marker = any('HAYATE_NATIVE_ACCEPTANCE_OK' in str(row.get('content', ''))
                 for row in rows if row.get('role') == 'assistant')
    print(json.dumps({'stage': 'result', 'session_id': session_id, 'run_id': run_id,
                      'status': status.get('status'), 'terminal_event': terminal, 'events': dict(counts),
                      'observed_child_count': len(children), 'history_rows': len(rows),
                      'assistant_marker': marker, 'deadline_stop_requested': stopped,
                      'scope': 'native-api-contract-probe-not-WebUI-E2E'}), flush=True)
    # Admission and completed runtime do not certify fulfilled instructions or WebUI acceptance.
    return 0 if status.get('status') == 'completed' and marker and len(children) >= 2 else 2


if __name__ == '__main__':
    try:
        sys.exit(main())
    except urllib.error.HTTPError as error:
        print(json.dumps({'stage': 'failure', 'kind': 'HTTPError', 'http_status': error.code}), flush=True)
        sys.exit(1)
    except Exception as error:
        # Avoid exception strings/response bodies: they may carry credential URLs or native text.
        print(json.dumps({'stage': 'failure', 'kind': type(error).__name__, 'outcome': 'unknown-inspect-emitted-test-identities-no-new-identity-retry'}), flush=True)
        sys.exit(1)
