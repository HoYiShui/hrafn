"""Hrafn research tools for local MCP stdio clients."""
import asyncio
import hashlib
import http.client
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

from jsonschema import Draft202012Validator
from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

import study_evidence as ev

server = Server('hrafn-research')
PAGE = 12000  # Unicode characters of compact JSON, shared across a batch.
REF = dict(type='string', format='uuid')
POSITIVE = dict(type='integer', minimum=1, maximum=2**53-1)
SESSION = dict(session_ref=REF)
STUDY = dict(**SESSION, task_ref=REF, revision=POSITIVE)
LIMIT = dict(POSITIVE, maximum=100)


def schema(properties, *required):
    return dict(type='object', properties=properties, required=list(required), additionalProperties=False)


reads = {
    'list_sessions': ('按交易系统名称或交易会话 UUID 子串检索可见交易会话。',
                      schema(dict(query=dict(type='string')))),
    'get_session_history': ('读取交易会话业务历史。下一页传 next_cursor 为 cursor。',
                            schema(dict(**SESSION, limit=LIMIT, cursor=dict(type='string')), 'session_ref')),
    'list_messages': ('读取交易会话消息。上一页传 next_before 为 before。',
                      schema(dict(**SESSION, limit=LIMIT, before=POSITIVE), 'session_ref')),
    'list_studies': ('列出会话内研究和版本。上一页传 next_before 为 before。',
                     schema(dict(**SESSION, before=POSITIVE), 'session_ref')),
    'get_study': ('读取研究，默认最新版本和摘要。raw=true 包含完整原始证据。',
                  schema(dict(**STUDY, raw=dict(type='boolean')), 'session_ref', 'task_ref')),
    'get_study_analysis': ('读取指定版本已有的 Python 分析，不发起生成。', schema(STUDY, *STUDY)),
    'get_today': ('读取今日页，保留 more 和观测状态。', schema({})),
    'get_review': ('读取决策复盘，可指定轮次和截止 UTC 毫秒。',
                   schema(dict(**SESSION, episode_ref=REF, as_of_ms=dict(POSITIVE, minimum=0)), 'session_ref')),
}
query_schema = dict(oneOf=[schema(dict(name=dict(const=name), arguments=args), 'name', 'arguments')
                           for name, (_, args) in reads.items()])
tools = {
    **reads,
    'batch_read': ('按顺序执行只读查询，逐项返回结果或错误，非原子快照。',
                   schema(dict(queries=dict(type='array', minItems=1, items=query_schema)), 'queries')),
    'get_page': ('传入上次返回的 next，重新授权读取下一段。按顺序拼接所有 fragment 后解析 JSON。',
                 schema(dict(query=query_schema, offset=POSITIVE, sha256=dict(type='string', pattern='^[a-f0-9]{64}$')),
                        'query', 'offset', 'sha256')),
    'export_study': ('经用户要求，在本机新目录导出指定版本的已复算 JSON 原始证据、CSV 表格和 Markdown 报告。',
                     schema(STUDY, *STUDY)),
}


@server.list_tools()
async def list_tools():
    return [types.Tool(name=name, description=description, inputSchema=args,
                       annotations=types.ToolAnnotations(readOnlyHint=name != 'export_study', destructiveHint=False))
            for name, (description, args) in tools.items()]


class Failure(Exception):
    pass


def get_core(path, parameters):
    if parameters:
        path += '?' + urlencode(parameters)
    conn = http.client.HTTPConnection('127.0.0.1', int(os.environ['API_PORT']), timeout=30)
    try:
        conn.request('GET', path, headers={'Authorization': 'Bearer ' + os.environ['API_AUTH_TOKEN']})
        response = conn.getresponse()
        if response.status != 200:
            raise Failure(f'HTTP {response.status}')
        data = ev.parse_json(response.read())
        if not isinstance(data, dict) or data.get('schema_version') != 1:
            raise Failure('invalid_core_response')
        return data
    finally:
        conn.close()


def read_query(query):
    name = query['name']
    args = query['arguments'].copy()
    if name == 'list_sessions':
        result = get_core('/v1/sessions', {})
        key = args.get('query', '').casefold()
        result['sessions'] = [s for s in result['sessions'] if key in s['name'].casefold()
                              or key in s['session_ref'].casefold()]
        return result
    if name == 'get_today':
        return get_core('/v1/personal/today', {})
    path = '/v1/sessions/' + ev.reference(args.pop('session_ref'))
    if name in ('get_session_history', 'list_messages'):
        args.setdefault('limit', 50)
        return get_core(path + ('/messages' if name == 'list_messages' else ''), args)
    if name == 'get_review':
        return get_core(path + '/review', args)
    if name == 'list_studies':
        return get_core(path + '/studies', args)
    path += '/studies/' + ev.reference(args.pop('task_ref'))
    if name == 'get_study_analysis':
        return get_core(path + '/analysis', args)
    raw = args.pop('raw', False)
    result = get_core(path, args)
    if not raw:
        result['has_artifact'] = result.pop('artifact') is not None
    return result


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def get_page(query, budget, offset=0, sha256=None):
    # Never retain response bytes. A cursor is a replayable query, not a read grant.
    data = read_query(query)
    if not offset and len(encode(data)) <= budget:
        return data
    metadata = {}
    if query['name'] == 'get_today':
        # Core stamps every response. Keep the observation clock outside the stable document.
        metadata['now_ms'] = data.pop('now_ms')
    text = encode(data)
    checksum = hashlib.sha256(text.encode()).hexdigest()
    if sha256 and checksum != sha256:
        raise Failure('source_changed')
    if offset >= len(text):
        raise Failure('invalid_offset')
    end = min(len(text), offset + budget)
    cursor = dict(query=query, offset=end, sha256=checksum) if end < len(text) else None
    return dict(fragment=text[offset:end], offset=offset, total_chars=len(text), sha256=checksum,
                next=cursor, **metadata)


def export_study(session_ref, task_ref, revision):
    root = Path(os.environ.get('HRAFN_STUDY_EXPORT_DIR', Path.home() / 'Hrafn-studies')).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as staging:
        folder = Path(staging) / 'study'
        checksum = ev.export_study(session_ref, task_ref, revision, folder)
        files = sorted(p.name for p in folder.iterdir())
        target = root / f'study-{task_ref}-r{revision}-{uuid4()}'
        folder.rename(target)
    return dict(directory=str(target), files=files, sha256=checksum)


def invoke(name, args, budget=PAGE):
    try:
        if name not in tools:
            raise Failure('unknown_tool')
        validator = Draft202012Validator(tools[name][1], format_checker=Draft202012Validator.FORMAT_CHECKER)
        if not validator.is_valid(args):
            raise Failure('invalid_arguments')
        token = os.getenv('API_AUTH_TOKEN', '')
        port = os.getenv('API_PORT', '')
        if not token.strip() or '\r' in token or '\n' in token or not port.isdecimal() or not 1 <= int(port) <= 65535:
            raise Failure('missing_core_environment')
        if name == 'batch_read':
            queries = args['queries']
            size = max(1, PAGE // len(queries))
            return dict(results=[invoke(q['name'], q['arguments'], size) for q in queries])
        if name == 'export_study':
            return export_study(**args)
        if name == 'get_page':
            return get_page(budget=budget, **args)
        return get_page(dict(name=name, arguments=args), budget)
    except Failure as exc:
        return dict(error=str(exc))
    except ev.Invalid as exc:
        return dict(error=str(exc) if re.fullmatch(r'HTTP \d{3}', str(exc)) else 'invalid_evidence')
    except (ConnectionError, TimeoutError, http.client.HTTPException):
        return dict(error='core_unavailable')
    except OSError:
        return dict(error='io_error')
    except Exception:
        # No raw exceptions, Core response bodies, environment or filesystem details in errors.
        return dict(error='invalid_response_or_configuration')


# Validate inside invoke so argument errors never echo supplied values in SDK messages.
@server.call_tool(validate_input=False)
async def call_tool(name, arguments):
    data = await asyncio.to_thread(invoke, name, arguments)
    return types.CallToolResult(content=[types.TextContent(type='text', text=encode(data))],
                                structuredContent=data, isError='error' in data)


async def main():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())


if __name__ == '__main__':
    asyncio.run(main())
