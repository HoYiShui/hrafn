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
  if (!/^https:\/\/www\.bls\.gov\/(?:bls\/news-release\/(?:cpi|empsit)\.htm|news\.release\/archives\/(?:cpi|empsit)_\d{8}\.htm)$/.test(target)) reject();
  return get(url, options, response => {
    console.log(JSON.stringify({ bls_http: response.statusCode, url: target, at_ms: Date.now() }));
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


def run_lab(workspace):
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
            raise RuntimeError((args[:2], result.returncode, result.stderr[:400]))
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
            assert response.status in {200, 201, 404}, (route, response.status, value.get('error'))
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
                known_at_ms = int(datetime.fromisoformat(cutoff).timestamp() * 1000)
                session = api('sessions', {'name': f'合成放量复盘 · BLS {series}'})['session_ref']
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
            emit(audit=audit, outcomes=outcomes)
            assert not any(audit.values())
        finally:
            for role, log in role_logs.items():
                for line in log.read_text().splitlines():
                    if '"bls_http":' in line or 'service unavailable' in line or 'core_ready' in line:
                        print(line, flush=True)
                emit(role=role, launched=True)


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='hrafn-bls-lab-') as folder:
        run_lab(Path(folder))
