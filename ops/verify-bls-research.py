"""Run two public BLS research questions through isolated Core and real local Astra."""

import base64
from contextlib import ExitStack, closing
from datetime import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import uuid


MODEL = 'codex/gpt-6.3-astra'
MODEL_BASE = 'http://127.0.0.1:3425'
TERMINAL = {'reply', 'failed', 'stopped', 'no_reply'}
CASES = [
    ('cpi', 'CPI', '2026-11-10', '2026-11-10T13:29:59.999+00:00'),
    ('employment', 'Employment Situation（非农）', '2026-11-06', '2026-11-06T13:30:00+00:00'),
]


def emit(**fields):
    print(json.dumps(fields, ensure_ascii=False), flush=True)


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait_for(read, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = read()
        if value is not None:
            return value
        time.sleep(0.5)
    raise TimeoutError('isolated Core did not report the expected state')


def network_guard(runtime_port):
    # Observe the native Core GET without changing its URL, DNS, identity or response.
    code = r'''
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const reject = () => { throw new Error('Unexpected network use in BLS lab'); };
const get = https.get;
http.get = http.request = https.request = reject;
https.get = (url, options, callback) => {
  const target = String(url);
  const bls = /^https:\/\/www\.bls\.gov\/(?:bls\/news-release\/(?:cpi|empsit)\.htm|news\.release\/archives\/(?:cpi|empsit)_\d{8}\.htm)$/.test(target);
  const fraser_dns = target === 'https://cloudflare-dns.com/dns-query?name=fraser.stlouisfed.org&type=A';
  if (!bls && !fraser_dns) reject();
  return get(url, options, response => {
    if (bls) console.log(JSON.stringify({ bls_http: response.statusCode, url: target, at_ms: Date.now() }));
    callback(response);
  });
};
syncBuiltinESMExports();
globalThis.WebSocket = class { constructor() { reject(); } };
const fetch_original = globalThis.fetch;
globalThis.fetch = (resource, options) => {
  const target = new URL(resource instanceof Request ? resource.url : resource);
  if (target.href !== MODEL_URL && target.origin !== RUNTIME_ORIGIN) reject();
  return fetch_original(resource, { ...options, redirect: 'error' });
};
'''.replace('MODEL_URL', json.dumps(MODEL_BASE + '/v1/messages')).replace(
        'RUNTIME_ORIGIN', json.dumps(f'http://127.0.0.1:{runtime_port}'))
    return 'data:text/javascript;base64,' + base64.b64encode(code.encode()).decode()


def stop_role(process):
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=12)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def get_case_evidence(db, event_ref):
    rows = db.execute('''SELECT t.tool_name, t.status, t.args_json, t.result_json, m.model, m.status
        FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
        WHERE t.input_id=? AND t.canonical_call_id IS NULL ORDER BY t.rowid''', (event_ref,)).fetchall()
    calls = []
    for name, status, args_json, result_json, model, model_status in rows:
        call = dict(tool=name, status=status, model=model, model_status=model_status)
        if name in {'tool_search', 'load_skill', 'web_search', 'web_fetch', 'read_web_fetch'}:
            result = json.loads(result_json) if result_json else None
            if name in {'web_fetch', 'read_web_fetch'} and result and 'text' in result:
                text = result.pop('text')
                result['text_sha256'] = hashlib.sha256(text.encode()).hexdigest()
                tail = result.pop('retained_tail', None)
                if tail is not None:
                    result['snapshot_sha256'] = hashlib.sha256((text + tail).encode()).hexdigest()
            call.update(args=json.loads(args_json), result=result)
        calls.append(call)
    return calls


def verify_fraser_pages(db, event, series, cutoff, calls, receipts):
    cpi = series == 'cpi'
    edition = 'consumer-price-index-6838/october-2026-742285' if cpi else 'employment-situation-144/october-2026-742275'
    catalog = 'https://fraser.stlouisfed.org/title/' + edition
    url = catalog + '/fulltext'
    published = 1794317400000 if cpi else 1793971800000
    assert cutoff == published - int(cpi)
    assert all(c['status'] == 'succeeded' and c['model'] == MODEL and c['model_status'] == 'succeeded' for c in calls)
    search_index = next(i for i, c in enumerate(calls) if c['tool'] == 'web_search')
    assert any('web_search' in c['result']['matches'] for c in calls[:search_index] if c['tool'] == 'tool_search')
    calls = [c for c in calls if c['tool'] != 'tool_search']
    tools = [c['tool'] for c in calls]
    assert tools[:2] == ['web_search', 'web_fetch'] and set(tools[2:]) == {'read_web_fetch'}
    search = calls[0]
    assert search['args']['source'] == 'fraser' and search['args']['bls_series'] == series
    assert search['args']['known_at_ms'] == search['result']['known_at_ms'] == cutoff
    assert search['result']['feed_url'] == catalog and search['result']['source'] == 'fraser'
    item, = search['result']['items']
    assert item['url'] == url and item['published_at_ms'] is None
    assert calls[1]['args'] == {'url': url, 'known_at_ms': cutoff}
    # Compare each actual model input with the persisted page and the original retained snapshot.
    rows = db.execute('''SELECT t.id, t.result_json,
        (SELECT json_extract(n.request_json, '$.messages[#-1].content') FROM model_calls n
         WHERE n.rowid > m.rowid ORDER BY n.rowid LIMIT 1)
        FROM tool_calls t JOIN model_calls m ON t.model_call_id=m.id
        WHERE t.input_id=? AND t.tool_name IN ('web_fetch','read_web_fetch') ORDER BY t.rowid''', (event,)).fetchall()
    snapshot = rows[0][0]
    first = json.loads(rows[0][1])
    body = first['text'] + first['retained_tail']
    assert len(body.split('\f')) == (38 if cpi else 39)
    assert ('increased 0.4 percent' if cpi else 'rose by 165,000') in body
    assert ('USDL-26-1685' if cpi else 'USDL-26-1632') in body
    total = len(body.encode('utf-16-le')) // 2
    offset, next_ref = 0, None
    chunks = []
    assert len(rows) == len(calls) - 1
    for index, (_, raw, content) in enumerate(rows):
        page = json.loads(raw)
        sent, = [json.loads(b['content']) for b in json.loads(content) if b['type'] == 'tool_result']
        assert 'retained_tail' not in sent and sent['text'] == page['text'] and sent['coverage'] == page['coverage']
        assert page['source'] == 'fraser' and page['feed_url'] == catalog and page['item']['url'] == url
        assert page['known_at_ms'] == cutoff and page['retrieved_at_ms'] == first['retrieved_at_ms'] > cutoff
        assert page['observed_after_cutoff'] and page['item']['published_at_ms'] == published
        assert page['item']['publication'] == ('after_cutoff' if cpi else 'by_cutoff')
        assert page['item']['freshness']['availability'] == ('publication_after_cutoff' if cpi else 'unverified')
        assert page['item']['latest_update'] == 'unknown'
        coverage = page['coverage']
        if index:
            assert calls[index + 1]['args']['page_ref'] == next_ref
        assert coverage['snapshot_ref'] == snapshot and coverage['start'] == offset and coverage['total'] == total
        chunks.append(page['text'])
        offset += len(page['text'].encode('utf-16-le')) // 2
        next_ref = coverage['next_page_ref']
        assert coverage['end'] == offset and coverage['end_of_body'] == (next_ref is None) == (offset == total)
    assert offset == total and ''.join(chunks) == body
    receipt, = [r['receipt'] for r in receipts if r['tool_call_ref'] == snapshot]
    assert receipt['coverage']['complete'] and receipt['coverage']['ranges'] == [[0, total]]
    assert receipt['known_at_ms'] == cutoff and receipt['retrieved_at_ms'] == first['retrieved_at_ms']
    assert receipt['item'] == first['item']
    note = chunks[-1][chunks[-1].rindex('NOTE:'):].strip()
    assert note.endswith('2025 lapse in appropriations.' if cpi else 'updated seasonal adjustment factors.')
    emit(series=series, pages=len(rows), snapshot=snapshot, total=total, note=note)
    return note, page


def read_fraser_issue(api, db, session, series, label, cutoff, cross_turn):
    scope = f'?scope=session:{session}'
    prompts = [
        f'只查圣路易斯联储 FRASER 馆藏的 2026 年 10 月美国 {label}。决策截止为 UTC Unix 毫秒 {cutoff}。'
        '先发现适用工具，检索后从头连续读到正文末尾。报告来源链接、刊号、核心数字、覆盖区间、取回时间、'
        '预定解禁和截止时可见性，逐字引用最末 NOTE。馆藏不可用就说明原因，不换源。不要交易或外发。',
        '只根据上轮证据，逐字复述最后一条 NOTE，解释它对比较的影响，并判断截止时能否确认馆藏已上线。不要调用工具。',
    ]
    bar = 15 * 60 * 1000
    last_open = cutoff // bar * bar - bar
    chart = dict(venue='hyperliquid', network='MAINNET', instrument='BTC', instrument_type='perpetual',
                 interval='15m', as_of_ms=cutoff, annotations=[dict(kind='trend_line',
                     start_ms=last_open - 2 * bar, end_ms=last_open, start_price='61000', end_price='62000')])
    if cross_turn:
        prompts[0] = ('这条 BTC 15 分钟趋势线是我画的合成假设。请核实宏观背景，说明它最多能给这条线什么依据。'
                      '只研究宏观来源，不查询行情。' + prompts[0])
        # Keep one line out of prior answers so recall alone cannot pass the last turn.
        prompts = [text + '本轮请勿引用或提及末条 NOTE 前一行的内容。' for text in prompts]
        prompts.append('回到第一轮的原始来源正文，用已取得的末页快照重新核对。逐字引用最后一条 NOTE，'
                       '逐字引用它前一行文字，再解释这对用宏观数据评价我画的 BTC 趋势线有什么限制。'
                       '不要从旧回答抄，也不要重新搜索或联网抓取。')
    for turn, prompt in enumerate(prompts):
        request = str(uuid.uuid4())
        payload = {'text': prompt}
        if cross_turn:
            payload.update(discussion_only=True)
            if not turn:
                payload['discussion'] = chart
        submitted = api('messages' + scope, payload, request)
        event = submitted['event_ref']
        emit(series=series, session=session, event=event, turn=turn, prompt=prompt, discussion=payload.get('discussion'))

        def finished():
            result = api(f'results/{request}{scope}&progress=1')
            return result if result.get('state') in TERMINAL else None

        reply = wait_for(finished, 1200)
        calls = get_case_evidence(db, event)
        history = api(f'sessions/{session}/messages?limit=10')['messages']
        message, = [m for m in history if m['event_ref'] == event]
        receipts = message.get('evidence', {}).get('web_sources', [])
        emit(series=series, turn=turn, state=reply['state'], reply=reply.get('text'), calls=calls, receipts=receipts)
        assert message['text'] == prompt and message['result'].get('text') == reply.get('text')
        assert reply['state'] == 'reply'
        # Core records the final reply as a host call even when Astra used no tools.
        assert calls[-1]['tool'] == 'record_input_processing' and calls[-1]['status'] == 'succeeded'
        request_json, = db.execute('''SELECT m.request_json FROM model_calls m JOIN tool_calls t ON t.model_call_id=m.id
            WHERE t.input_id=? AND t.tool_name='record_input_processing' ''', (event,)).fetchone()
        model_request = json.loads(request_json)
        snapshot = json.loads(model_request['messages'][0]['content'])
        context = snapshot['context']
        if not turn:
            origin = event
            note, tail = verify_fraser_pages(db, event, series, cutoff, calls[:-1], receipts)
            if cross_turn:
                assert message['discussion'] == chart
                active, = [entry for entry in snapshot['inputs'] if entry['input_ref'] == origin]
                prefix, _, chart_payload = active['text'].partition('\n')
                assert prefix == 'HRAFN_DESKTOP_DISCUSSION_V1' and json.loads(chart_payload)['discussion'] == chart
                prior_line = tail['text'][:tail['text'].rindex('NOTE:')].rstrip().splitlines()[-1]
                assert prior_line not in reply['text']
        elif turn == 1:
            if cross_turn:
                assert prior_line not in reply['text']
            assert len(calls) == 1 and not receipts
            previous, = [entry for entry in context['history'] if entry['input_ref'] == origin]
            assert ' '.join(note.split()) in ' '.join(previous['reply'].split())
        else:
            reads = [call for call in calls[:-1] if call['tool'] == 'read_web_fetch']
            assert all(call['tool'] in {'tool_search', 'read_web_fetch'} for call in calls[:-1])
            read, = reads
            assert read['status'] == 'succeeded' and read['args']['source_input_ref'] == origin
            assert read['args']['url'] == tail['item']['url']
            previous, = [entry for entry in context['history'] if entry['input_ref'] == origin]
            assert previous['discussion'] == chart and tail['item']['url'] in previous['web_source_urls']
            page, = [json.loads(block['content']) for message in model_request['messages']
                     if isinstance(message['content'], list) for block in message['content']
                     if block['type'] == 'tool_result' and json.loads(block['content']).get('source_input_ref') == origin]
            assert page == dict(tail, research_tool='read_web_fetch', source_input_ref=origin)
            receipt, = [r['receipt'] for r in receipts if r['tool_name'] == 'read_web_fetch']
            assert receipt['coverage']['ranges'] == [[tail['coverage']['start'], tail['coverage']['end']]]
            assert not receipt['coverage']['complete']
            assert prior_line in reply['text']
        assert ' '.join(note.split()) in ' '.join(reply['text'].split())
    return dict(series=series, body_complete=True, follow_up=True, source_reread=cross_turn)


def run_lab(workspace, fraser=False, cross_turn=False, series_filter=None):
    node = subprocess.check_output(['mise', 'which', 'node'], text=True).strip()
    api_port, runtime_port = free_port(), free_port()
    while runtime_port == api_port:
        runtime_port = free_port()
    api_token, config_token, runtime_token = (str(uuid.uuid4()) for _ in range(3))
    db_path = workspace / 'core.sqlite'
    env = dict(PATH=os.defpath, HOME=str(workspace), HRAFN_DB_PATH=str(db_path),
               HRAFN_CONFIG_DIR=str(workspace / 'config'), TOOL_RUNTIME_PORT=str(runtime_port),
               TOOL_RUNTIME_TOKEN=runtime_token)
    core_env = dict(env, API_PORT=str(api_port), API_AUTH_TOKEN=api_token, CONFIG_AUTH_TOKEN=config_token)
    cli_env = dict(PATH=os.defpath, HOME=str(workspace), API_PORT=str(api_port), API_AUTH_TOKEN=api_token,
                   CONFIG_AUTH_TOKEN=config_token)

    def cli(*args, body=None):
        result = subprocess.run([node, '--import', 'tsx', 'src/cli/main.ts', *args], env=cli_env,
                                input=json.dumps(body) if body is not None else None, text=True, capture_output=True, timeout=20)
        if result.returncode:
            raise RuntimeError((args[:2], result.returncode))
        return json.loads(result.stdout)

    def api(route, body=None, request=None):
        headers = {'Authorization': 'Bearer ' + api_token}
        if body is not None:
            headers.update({'Idempotency-Key': request or str(uuid.uuid4()), 'Content-Type': 'application/json'})
        with closing(http.client.HTTPConnection('127.0.0.1', api_port, timeout=6)) as conn:
            conn.request('GET' if body is None else 'POST', '/v1/' + route,
                         None if body is None else json.dumps(body), headers)
            response = conn.getresponse()
            value = json.loads(response.read())
            if response.status not in {200, 201, 404}:
                emit(api_route=route.split('?', 1)[0], http_status=response.status)
                raise AssertionError('Isolated Core rejected the request')
            return value

    with ExitStack() as stack:
        role_logs = {}
        try:
            processes = []
            for role, role_env in [('core', core_env), ('agent', env)]:
                log = workspace / (role + '.log')
                writer = stack.enter_context(log.open('w'))
                process = subprocess.Popen([node, '--import', 'tsx', '--import', network_guard(runtime_port),
                                            'src/bootstrap/role-process.ts', '--roles=' + role],
                                           env=role_env, stdout=writer, stderr=writer)
                stack.callback(stop_role, process)
                role_logs[role] = log
                processes.append(process)

            def ready():
                assert all(process.poll() is None for process in processes), 'isolated role exited during boot'
                try:
                    return api('personal/today')
                except ConnectionError:
                    return None

            wait_for(ready, 25)
            # "model" is Hrafn's documented loopback Messages client identifier.
            cli('credential', 'provider', 'add', 'magpie', '--stdin', body={
                'protocol': 'messages', 'base_url': MODEL_BASE, 'timeout_ms': 120000, 'api_key': 'model',
                'models': [{'model': MODEL, 'max_tokens': 8192, 'default_max_tokens': 4096}],
            })
            choice = ('model', 'use', 'magpie', MODEL)
            preview = cli(*choice, '--dry-run')
            cli(*choice, '--confirm', '--expected-version', str(preview['expected_version']),
                '--preview-id', preview['preview_id'], '--request-id', str(uuid.uuid4()))
            emit(provider='magpie', model=MODEL, roles=['core', 'agent'])

            db = stack.enter_context(closing(sqlite3.connect(f'{db_path.as_uri()}?mode=ro', uri=True)))
            outcomes = []
            for series, label, day, cutoff in CASES:
                if series_filter and series != series_filter:
                    continue
                known_at_ms = int(datetime.fromisoformat(cutoff).timestamp() * 1000)
                session = api('sessions', {'name': f'合成放量复盘 · BLS {series}'})['session_ref']
                if fraser:
                    try:
                        outcomes.append(read_fraser_issue(api, db, session, series, label, known_at_ms, cross_turn))
                    except (AssertionError, KeyError, ValueError, IndexError, TypeError, StopIteration, TimeoutError) as error:
                        import traceback
                        outcomes.append(dict(series=series, failure=type(error).__name__,
                                             line=traceback.extract_tb(error.__traceback__)[-1].lineno))
                        emit(**outcomes[-1])
                    continue
                scope = f'?scope=session:{session}'
                request = str(uuid.uuid4())
                prompt = (f'合成复盘场景：我标记了 {day} 13:25–13:35 UTC 的放量窗口。以 {cutoff} '
                          f'（{known_at_ms} UTC Unix 毫秒）为决策截止。仅查美国劳工统计局 {label} '
                          f'在 {day} 发布的官方归档。先发现适用工具，检索并在命中后读取原文，'
                          '详细报告实际读到的正文范围、发布声明与时区、数据修订、页面修改日、取回时间和截止时能否看到。'
                          '来源拒绝时保留原因，不重试，不换来源。不需要查行情或执行交易。')
                submitted = api('messages' + scope, {'text': prompt}, request)

                def finished():
                    result = api(f'results/{request}{scope}&progress=1')
                    return result if result.get('state') in TERMINAL else None

                reply = wait_for(finished, 240)
                calls = get_case_evidence(db, submitted['event_ref'])
                searches = [call for call in calls if call['tool'] == 'web_search' and call['status'] == 'succeeded']
                result = searches[-1]['result'] if searches else {}
                pages = [call['result'] for call in calls if call['tool'] in {'web_fetch', 'read_web_fetch'}
                         and call['status'] == 'succeeded' and 'coverage' in (call['result'] or {})]
                code = 'cpi' if series == 'cpi' else 'empsit'
                stamp = datetime.fromisoformat(day).strftime('%m%d%Y')
                edition_url = f'https://www.bls.gov/news.release/archives/{code}_{stamp}.htm'
                history = api(f'sessions/{session}/messages?limit=10')['messages']
                receipts = history[0].get('evidence', {}).get('web_sources', []) if history else []
                complete = any(receipt.get('coverage', {}).get('complete') is True
                               and receipt['item']['url'] == edition_url and receipt['known_at_ms'] == known_at_ms
                               for receipt in (call['receipt'] for call in receipts))
                outcomes.append(dict(series=series, search_error=result.get('error'), body_complete=complete))
                emit(series=series, known_at_ms=known_at_ms, state=reply['state'], reply=reply.get('text'),
                     calls=calls, visible_receipts=receipts, body_complete=complete)
                assert reply['state'] == 'reply'
                assert searches and all(call['args']['source'] == 'bls' and call['args']['bls_series'] == series
                                        and call['args']['known_at_ms'] == known_at_ms for call in searches), searches
                assert any(call['tool'] == 'tool_search' and call['status'] == 'succeeded' for call in calls)
                assert all(call['model'] == MODEL and call['model_status'] == 'succeeded' for call in calls)
                assert all(page['source'] == 'bls' and page['known_at_ms'] == known_at_ms for page in pages)

            audit = {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                     for table in ('order_attempts', 'orders', 'fills')}
            audit['external_outbox'] = db.execute("SELECT count(*) FROM outbox_messages WHERE dedupe_key NOT LIKE 'http:%'").fetchone()[0]
            audit['telegram_inputs'] = db.execute("SELECT count(*) FROM inbox_events WHERE source LIKE 'telegram:%'").fetchone()[0]
            if fraser:
                for table in ('proposals', 'watches', 'telegram_config_changes'):
                    audit[table] = db.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                audit['unexpected_tools'] = db.execute('''SELECT count(*) FROM tool_calls WHERE canonical_call_id IS NOT NULL
                    OR tool_name NOT IN ('tool_search','web_search','web_fetch','read_web_fetch','record_input_processing')''').fetchone()[0]
                models = db.execute('''SELECT model, json_extract(response_json, '$.model'), status, count(*)
                    FROM model_calls GROUP BY 1,2,3''').fetchall()
                emit(models=models)
            emit(audit=audit, outcomes=outcomes)
            if fraser:
                assert models and all(row[:3] == (MODEL, MODEL, 'succeeded') for row in models)
                assert all('failure' not in outcome for outcome in outcomes)
            assert not any(audit.values())
        finally:
            for role, log in role_logs.items():
                for line in log.read_text().splitlines():
                    if '"bls_http":' in line or 'service unavailable' in line or 'core_ready' in line:
                        print(line, flush=True)
                emit(role=role, launched=True)


if __name__ == '__main__':
    os.umask(0o077)
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--fraser', action='store_true')
    parser.add_argument('--cross-turn', action='store_true', help='Include a BTC chart attachment and a retained-page follow-up')
    parser.add_argument('--series', choices=[case[0] for case in CASES])
    args = parser.parse_args()
    if args.cross_turn and not args.fraser:
        parser.error('--cross-turn requires --fraser')
    with tempfile.TemporaryDirectory(prefix='hrafn-bls-lab-') as folder:
        run_lab(Path(folder), args.fraser, args.cross_turn, args.series)
