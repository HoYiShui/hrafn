"""Integration client launched by study-mcp.test.mjs with a temporary Core."""
import asyncio
import hashlib
import json
import os
import socket
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

import study_evidence as ev


@asynccontextmanager
async def connect(token, port=None):
    env = dict(API_PORT=str(port or os.environ['API_PORT']), API_AUTH_TOKEN=token, HOME=os.environ['HOME'])
    params = StdioServerParameters(command=sys.executable, args=['-B', str(Path(__file__).with_name('study_mcp.py'))], env=env)
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        info = await client.initialize()
        assert info.capabilities.tools is not None
        yield client, info.protocolVersion


async def main():
    token = os.environ['API_AUTH_TOKEN']
    async with connect(token) as (client, protocol):
        tools = (await client.list_tools()).tools
        names = {t.name for t in tools}
        assert {t.name for t in tools if not t.annotations.readOnlyHint} == {'export_study'}
        print(f'initialize {protocol}, tools/list {len(names)}')

        async def call(name, args, error=None):
            assert name in names
            result = await client.call_tool(name, args)
            assert token not in result.model_dump_json()
            data = json.loads(result.content[0].text)
            assert result.structuredContent == data
            assert result.isError == (error is not None) and data.get('error') == error, (name, data.get('error'))
            return data

        sessions = (await call('list_sessions', dict(query='mcp')))['sessions']
        assert len(sessions) == 1 and sessions[0]['name'] == 'MCP 合成研究'
        session = dict(session_ref=sessions[0]['session_ref'])
        assert not (await call('list_sessions', dict(query='no such name')))['sessions']
        study, = (await call('list_studies', session))['studies']
        key = dict(**session, task_ref=study['task_ref'], revision=study['revision'])
        assert (await call('get_study', key))['has_artifact']
        assert (await call('get_study_analysis', key))['analysis'] is None
        await call('get_session_history', dict(**session, limit=1))
        await call('list_messages', dict(**session, limit=1))
        queries = [dict(name='get_today', arguments={}), dict(name='get_study', arguments=dict(key, task_ref=str(uuid4()))),
                   dict(name='get_review', arguments=session), dict(name='get_study', arguments=dict(key, raw=True))]
        today, denied, review, page = (await call('batch_read', dict(queries=queries)))['results']
        assert any(item.get('task_ref') == key['task_ref'] for item in today['items'])
        assert denied == {'error': 'HTTP 404'} and review['session_ref'] == session['session_ref']
        for name in ('export_study', 'batch_read', 'POST'):
            result = await client.call_tool('batch_read', dict(queries=[dict(name=name, arguments=key)]))
            assert result.isError
        print('batch_read today / HTTP 404 / review / raw, export + recursion + POST blocked')
        cursor = page['next']
        assert cursor
        await call('get_page', dict(cursor, sha256='0'*64), 'source_changed')
        text = ''
        pages = 0
        while True:
            assert page['offset'] == len(text)
            text += page['fragment']
            pages += 1
            if not page['next']:
                break
            page = await call('get_page', page['next'])
        assert hashlib.sha256(text.encode()).hexdigest() == cursor['sha256']
        raw = json.loads(text)
        ev.verify_response(raw, key['task_ref'], key['revision'])
        export = await call('export_study', key)
        directory = Path(export['directory'])
        assert export['files'] == ['evidence.json', 'matches.csv', 'summary.md']
        assert ev.verify_file(directory, export['sha256']) == ev.digest(dict(**session, **raw))
        assert directory.stat().st_mode & 0o077 == 0
        assert all(p.stat().st_mode & 0o077 == 0 for p in directory.iterdir())
        print(f'{pages} pages reconstructed ({len(text)} chars), JSON + CSV + Markdown verified')
        fallback = Path.home() / 'cli-export'
        subprocess.run([sys.executable, '-B', '-S', ev.__file__, 'export', '--session', session['session_ref'],
                        '--task', key['task_ref'], '--revision', str(key['revision']), '--out', str(fallback)],
                       check=True, capture_output=True)
        assert all((fallback / p.name).read_bytes() == p.read_bytes() for p in directory.iterdir())
        print('text fallback equals structuredContent, standalone CLI export byte-identical')
        with socket.socket() as offline:
            offline.bind(('127.0.0.1', 0))
            async with connect(token, offline.getsockname()[1]) as (unavailable, _):
                result = await unavailable.call_tool('get_page', cursor)
                assert result.isError and result.structuredContent == {'error': 'core_unavailable'}
                print('offline Core: core_unavailable, no local file fallback')
        print('archive', flush=True)
        assert sys.stdin.readline().strip() == 'archived'
        await call('get_page', cursor, 'HTTP 404')
        await call('get_study', key, 'HTTP 404')
        await call('export_study', key, 'HTTP 404')
        assert not (await call('list_studies', session))['studies']
        assert list(directory.parent.iterdir()) == [directory]
        print('revoked: old cursor / study / export HTTP 404, empty list, no extra files')
    async with connect(str(uuid4())) as (client, _):
        result = await client.call_tool('list_sessions', {})
        assert result.isError and result.structuredContent == {'error': 'HTTP 401'}
        print('wrong token: HTTP 401')
    async with connect('') as (client, _):
        result = await client.call_tool('get_today', {})
        assert result.isError and result.structuredContent == {'error': 'missing_core_environment'}
        print('missing token: missing_core_environment')


if __name__ == '__main__':
    asyncio.run(main())
