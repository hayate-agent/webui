"""Supported Hermes platform plugin. Never imports CLI/TUI dispatch internals.

The native /api/platforms/hayate_webui/events route authenticates through this
adapter. Both text and commands enter BasePlatformAdapter.handle_message, so the
normal gateway owns authorization, busy policy, commands, skills and agent turns.
"""
import asyncio
import hashlib
import hmac
from uuid import UUID, uuid4

PLATFORM = 'hayate_webui'
PRINCIPAL = 'hayate-webui-owner'


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(UUID(value, version=4)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def adapter_class():
    from gateway.config import Platform
    from gateway.platforms.base import BasePlatformAdapter, SendResult
    from gateway.platforms.event import MessageEvent, MessageType
    from gateway.session import SessionSource
    from gateway.platforms._shared import get_scoped_secret

    class WebUIAdapter(BasePlatformAdapter):
        def __init__(self, config, state, profile):
            super().__init__(config, Platform(PLATFORM))
            self.state = state
            self.profile = profile
            self.store = None
            self.waiters = {}
            self.inflight = {}
            self.state_lock = asyncio.Lock()

        def set_session_store(self, store):
            super().set_session_store(store)
            self.store = store

        async def connect(self, *, is_reconnect=False):
            if (self.config.extra or {}).get('allow_from') != [PRINCIPAL]:
                raise ValueError('Explicit WebUI owner allowlist required')
            self._mark_connected()
            return True

        async def disconnect(self):
            # Never stop gateway-owned work just because a client disconnects.
            self._mark_disconnected()

        def verify_http_event_request(self, auth_header):
            key = get_scoped_secret('API_SERVER_KEY', '')
            supplied = auth_header[7:] if auth_header.startswith('Bearer ') else ''
            return (bool(key) and hmac.compare_digest(key.encode(), supplied.encode()), 'invalid_webui_key')

        def source(self, chat):
            return SessionSource(platform=self.platform, chat_id=chat, chat_type='dm',
                                 user_id=PRINCIPAL, profile=self.profile)

        async def native_id(self, chat):
            if self.store is None:
                raise RuntimeError('Gateway session store unavailable')
            entry = await asyncio.to_thread(self.store.get_or_create_session, self.source(chat))
            return entry.session_id

        async def dispatch_http_event(self, payload):
            if (self.config.extra or {}).get('allow_from') != [PRINCIPAL]:
                raise ValueError('Explicit WebUI owner allowlist required')
            action = payload.get('action')
            if action == 'capabilities':
                return {'protocol': 'hayate-webui-gateway-v1', 'native_commands': True,
                        'session_adoption': False}
            chats = self.state.get('chats', {})
            if action == 'list':
                # An interrupted native-session create must not poison unrelated chats.
                return {'chats': [row for row in chats.values() if row.get('nativeId')]}
            chat = payload.get('chat_id')
            if not valid_uuid(chat):
                raise ValueError('Stable connector chat UUID required')
            if action == 'create':
                async with self.state_lock:
                    chats = self.state.get('chats', {})
                    if chat not in chats:
                        if len(chats) >= 200:
                            raise ValueError('WebUI chat quota exceeded')
                        # Record intent before native session creation; do not adopt any existing id.
                        chats[chat] = {'id': chat, 'title': str(payload.get('title') or 'Hermes WebUI')[:200]}
                        self.state.set('chats', chats)
                    native = await self.native_id(chat)
                    chats[chat]['nativeId'] = native
                    self.state.set('chats', chats)
                    return chats[chat]
            if chat not in chats:
                raise ValueError('Chat not owned by this plugin')
            if action == 'read':
                return {**chats[chat], 'busy': bool(self.inflight.get(chat)),
                        'revision': chats[chat].get('revision', 0),
                        'commands': chats[chat].get('commands', [])}
            operation = payload.get('operation_id')
            if not valid_uuid(operation):
                raise ValueError('Stable operation UUID required')
            key = 'op:' + operation
            if action == 'operation-status':
                receipt = self.state.get(key)
                if receipt and receipt['chatId'] == chat:
                    return receipt
                return {'status': 'unknown'}
            fingerprint = hashlib.sha256(repr((action, chat, payload.get('text'))).encode()).hexdigest()
            prior = self.state.get(key)
            if prior:
                if prior['fingerprint'] != fingerprint:
                    raise ValueError('Operation identity conflict')
                return prior
            if action != 'send' or not isinstance(payload.get('text'), str) or not payload['text'].strip() or len(payload['text']) > 32000:
                raise ValueError('Bounded text required')
            # Durable pending fence before admission. Reconnects never re-execute commands.
            async with self.state_lock:
                prior = self.state.get(key)
                if prior:
                    if prior['fingerprint'] != fingerprint:
                        raise ValueError('Operation identity conflict')
                    return prior
                receipt = {'fingerprint': fingerprint, 'status': 'pending', 'operationId': operation,
                           'chatId': chat, 'output': '',
                           'command': payload['text'] if payload['text'].startswith('/') else None}
                self.state.set(key, receipt)
            waiter = asyncio.get_running_loop().create_future()
            self.waiters[operation] = waiter
            event = MessageEvent(text=payload['text'], message_type=MessageType.COMMAND if payload['text'].startswith('/') else MessageType.TEXT,
                                 source=self.source(chat), message_id=operation)
            try:
                await self.handle_message(event)
                # Busy bypass commands may reply inline without a processing-complete hook.
                receipt = self.state.get(key)
                if receipt['status'] not in ('completed', 'output-ready', 'failed'):
                    await asyncio.wait_for(asyncio.shield(waiter), timeout=15)
            except TimeoutError:
                pass  # Pending is truthful, not a command completion acknowledgement.
            finally:
                # HTTP waiters are disposable, including timeouts and disconnected requests.
                # The durable receipt, not this future, owns the replay fence.
                self.waiters.pop(operation, None)
            return self.state.get(key)

        async def send(self, chat_id, content, reply_to=None, metadata=None):
            if not valid_uuid(reply_to):
                return SendResult(success=False, error='Uncorrelated WebUI output')
            key = 'op:' + reply_to
            async with self.state_lock:
                receipt = self.state.get(key)
                if not receipt or receipt['chatId'] != chat_id:
                    return SendResult(success=False, error='Unknown WebUI operation')
                receipt['output'] = (receipt['output'] + str(content))[-12000:]
                # Actual output delivery is a native result, even for an inline busy command.
                receipt['status'] = 'output-ready'
                self.state.set(key, receipt)
                chats = self.state.get('chats', {})
                if chat_id in chats:
                    row = chats[chat_id]
                    row['revision'] = row.get('revision', 0) + 1
                    if receipt.get('command'):
                        commands = [c for c in row.get('commands', []) if c['id'] != reply_to]
                        commands.append({'id': reply_to, 'text': receipt['command'], 'output': receipt['output']})
                        row['commands'] = commands[-10:]
                    self.state.set('chats', chats)
            waiter = self.waiters.get(reply_to)
            if waiter and not waiter.done():
                waiter.set_result(True)
            return SendResult(success=True, message_id=str(uuid4()))

        async def on_processing_start(self, event):
            self.inflight.setdefault(event.source.chat_id, set()).add(event.message_id)
            async with self.state_lock:
                chats = self.state.get('chats', {})
                row = chats.get(event.source.chat_id)
                if row is not None:
                    row['revision'] = row.get('revision', 0) + 1
                    self.state.set('chats', chats)

        async def on_processing_complete(self, event, outcome):
            operation = event.message_id
            key = 'op:' + operation
            async with self.state_lock:
                receipt = self.state.get(key)
                if receipt:
                    receipt['status'] = 'completed' if outcome.value == 'success' else 'failed'
                    self.state.set(key, receipt)
                    chats = self.state.get('chats', {})
                    chat = event.source.chat_id
                    if chat in chats:
                        chats[chat]['nativeId'] = await self.native_id(chat)
                        chats[chat]['revision'] = chats[chat].get('revision', 0) + 1
                        self.state.set('chats', chats)
            active = self.inflight.get(event.source.chat_id, set())
            active.discard(operation)
            if not active:
                self.inflight.pop(event.source.chat_id, None)
            waiter = self.waiters.pop(operation, None)
            if waiter and not waiter.done():
                waiter.set_result(True)

        async def get_chat_info(self, chat_id):
            return {'name': 'Hermes WebUI', 'type': 'dm'}

    return WebUIAdapter


def register(ctx):
    cls = adapter_class()
    ctx.register_platform(
        name=PLATFORM, label='Hayate WebUI',
        adapter_factory=lambda config: cls(config, ctx.state, ctx.profile_name),
        check_fn=lambda: True,
        validate_config=lambda config: (config.extra or {}).get('allow_from') == [PRINCIPAL],
        platform_hint='The user is chatting through Hayate WebUI. Native slash commands are gateway-owned.',
        max_message_length=12000,
    )
