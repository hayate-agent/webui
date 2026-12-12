"""Opt-in real Hermes imports, isolated home. No provider request or live user data.
Run: HERMES_SOURCE=/path/to/hermes python test/hermes-gateway-plugin.py
"""
import asyncio
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
from uuid import uuid4

home = tempfile.TemporaryDirectory(prefix='hermes-webui-plugin-')
os.environ['HERMES_HOME'] = home.name
os.environ['HERMES_TEST_ISOLATION'] = '1'
os.environ['HERMES_DISABLE_LAZY_INSTALLS'] = '1'
os.environ['API_SERVER_KEY'] = 'isolated-webui-plugin-test-key'
sys.path.insert(0, os.environ['HERMES_SOURCE'])

from gateway.config import GatewayConfig, PlatformConfig
from gateway.run import GatewayRunner
from hermes_cli.plugins import PluginManager, PluginContext, PluginManifest

spec = importlib.util.spec_from_file_location('hayate_gateway_plugin', Path(__file__).parents[1] / 'hermes-adapter/gateway-plugin/__init__.py', submodule_search_locations=[str(Path(__file__).parents[1] / 'hermes-adapter/gateway-plugin')])
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)
plugin = sys.modules[spec.name + '.adapter']


async def main():
    manager = PluginManager()
    ctx = PluginContext(PluginManifest(name='hayate-webui-gateway', version='0.1.0', description='test'), manager)
    registered = {}
    # Exercise the real supported registration, retaining the factory for the fixture.
    register = ctx.register_platform
    def capture(**kw):
        registered.update(kw)
        return register(**kw)
    ctx.register_platform = capture
    plugin.register(ctx)
    cfg = PlatformConfig(enabled=True, extra={'allow_from': [plugin.PRINCIPAL]})
    adapter = registered['adapter_factory'](cfg)
    runner = GatewayRunner(GatewayConfig(sessions_dir=Path(home.name) / 'sessions'))
    runner.adapters[adapter.platform] = adapter
    adapter.gateway_runner = runner
    adapter.set_session_store(runner.session_store)
    adapter.set_message_handler(runner._handle_message)
    await adapter.connect()
    assert adapter.verify_http_event_request('Bearer isolated-webui-plugin-test-key')[0]
    assert not adapter.verify_http_event_request('Bearer wrong')[0]
    chat = str(uuid4())
    created = await adapter.dispatch_http_event({'action': 'create', 'chat_id': chat})
    assert created['nativeId']
    # Incomplete native creation does not break the catalog and is safely recoverable.
    original_native_id = adapter.native_id
    async def unavailable(chat):
        raise RuntimeError('simulated unavailable store')
    adapter.native_id = unavailable
    interrupted = str(uuid4())
    try:
        await adapter.dispatch_http_event({'action': 'create', 'chat_id': interrupted})
    except RuntimeError:
        pass
    assert len((await adapter.dispatch_http_event({'action': 'list'}))['chats']) == 1
    adapter.native_id = original_native_id
    assert (await adapter.dispatch_http_event({'action': 'create', 'chat_id': interrupted}))['nativeId']
    operation = str(uuid4())
    request = {'action': 'send', 'chat_id': chat, 'operation_id': operation, 'text': '/version'}
    result = await adapter.dispatch_http_event(request)
    assert result['output'], result
    assert result['status'] in ('completed', 'output-ready'), result
    # Stable identity fences prevent mutation replay even after constructing a new adapter.
    assert (await adapter.dispatch_http_event(request))['output'] == result['output']
    other = registered['adapter_factory'](cfg)
    assert (await other.dispatch_http_event(request))['output'] == result['output']
    try:
        await adapter.dispatch_http_event({**request, 'text': '/stop'})
    except ValueError:
        pass
    else:
        raise AssertionError('changed operation was accepted')
    view = await adapter.dispatch_http_event({'action': 'read', 'chat_id': chat})
    assert view['commands'][-1]['output'] == result['output']
    assert view['revision'] > 0
    assert not adapter.waiters
    # Session mutations must affect the same gateway-owned route, without a model turn.
    reset = await adapter.dispatch_http_event({'action': 'send', 'chat_id': chat, 'operation_id': str(uuid4()), 'text': '/new'})
    assert reset['output'], reset
    approved = await adapter.dispatch_http_event({'action': 'send', 'chat_id': chat, 'operation_id': str(uuid4()), 'text': '/approve'})
    assert approved['output'], approved
    for _ in range(100):
        latest = await adapter.dispatch_http_event({'action': 'read', 'chat_id': chat})
        if not latest['busy']:
            break
        await asyncio.sleep(.01)
    assert not latest['busy'], latest
    assert latest['nativeId'] != created['nativeId'], (created, latest)
    assert not runner._running_agents, 'native command must not launch an agent/model turn'
    from gateway.platforms.base import ProcessingOutcome
    original_handle = adapter.handle_message
    async def immediate_failure(event):
        await adapter.on_processing_complete(event, ProcessingOutcome.FAILURE)
    adapter.handle_message = immediate_failure
    failed = await adapter.dispatch_http_event({'action': 'send', 'chat_id': chat, 'operation_id': str(uuid4()), 'text': '/version'})
    assert failed['status'] == 'failed', failed
    assert not adapter.waiters
    seen = []
    async def capture(event):
        seen.append(event)
        await adapter.on_processing_start(event)
        started = await adapter.dispatch_http_event({'action': 'read', 'chat_id': chat})
        assert {'id': event.message_id, 'status': 'processing'} in started['submission_statuses']
        await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    adapter.handle_message = capture
    prompt_id = str(uuid4())
    await adapter.dispatch_http_event({'action': 'send', 'chat_id': chat, 'operation_id': prompt_id, 'text': 'Hello', 'guide': '<webui_openui>guide</webui_openui>'})
    final = await other.dispatch_http_event({'action': 'read', 'chat_id': chat})
    assert {'id': prompt_id, 'status': 'unknown'} in final['submission_statuses'], 'platform delivery success is not a native model outcome'
    assert {'id': failed['operationId'], 'status': 'failed'} in final['submission_statuses']
    assert seen and seen[0].channel_prompt == '<webui_openui>guide</webui_openui>', 'dashboard guide is the ephemeral channel prompt'
    assert seen[0].text == 'Hello'
    adapter.handle_message = original_handle
    print('PASS: real GatewayRunner /version via supported platform plugin, output, auth, durable replay fence')
    await adapter.disconnect()
    if runner._executor:
        runner._executor.shutdown(wait=True)

try:
    asyncio.run(main())
finally:
    home.cleanup()
