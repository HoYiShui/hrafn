"""Verify an approved Skill and saved analysis with Magpie in an Omarchy lab checkout."""

import base64
from contextlib import closing, contextmanager
from decimal import Decimal
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
import uuid


ROOT = Path.cwd().resolve()
NODE = ROOT.parent / 'bin/node'
BAR_MS = 4 * 3600 * 1000
TERMINAL = {'completed', 'failed', 'cancelled'}


def uid():
    return str(uuid.uuid4())


def record(**event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait_for(read, timeout=250):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value is not None:
            return value
        time.sleep(0.5)
    raise TimeoutError('isolated runtime did not reach the expected state')


def prepare_lab(workspace):
    source = ROOT.parent / 'data/study-0a2eebe9.sqlite'
    with closing(sqlite3.connect(f'{source.as_uri()}?mode=ro', uri=True)) as prior:
        selection = prior.execute('SELECT selection_json FROM model_config_history ORDER BY version DESC LIMIT 1').fetchone()[0]
    model = json.loads(selection)
    assert model['provider']['name'] == 'magpie' and model['model'].endswith('/gpt-6.3-astra')
    original = ROOT.parent / 'config/provider/magpie.json'
    config = workspace / 'config/provider'
    config.mkdir(parents=True, mode=0o700)
    (config / 'magpie.json').write_bytes(original.read_bytes())
    db = sqlite3.connect(workspace / 'lab.sqlite', timeout=5, isolation_level=None)
    db.executescript((ROOT / 'src/store/schema.sql').read_text())
    db.execute('''INSERT INTO model_config_updates
      (version,expected_version,request_id,fingerprint,action,selection_json,changed_at,apply_state)
      VALUES (1,0,?,?,'import',?,?,'applied')''', (uid(), '0' * 64, selection, int(time.time() * 1000)))
    record(model=model['model'], provider='magpie')
    return db, model['base_url'].rstrip('/') + '/v1/messages'


def fetch_guard(model_url, tools_port):
    script = '''
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new TypeError('Transport unavailable in research lab'); };
const readPublic = https.get.bind(https);
http.get = http.request = https.request = blocked;
https.get = (url, options, handle) => {
  const source = ['blocks', 'mempool', 'fee-estimates'].some(name => url === 'https://blockstream.info/api/' + name);
  const resolution = url === 'https://cloudflare-dns.com/dns-query?name=blockstream.info&type=A';
  if (!CHAIN_ENABLED || !(source || resolution) || options?.rejectUnauthorized !== true
      || options?.auth || new Headers(options?.headers).has('Authorization')) blocked();
  return readPublic(url, options, handle);
};
globalThis.WebSocket = class { constructor() { blocked(); } };
syncBuiltinESMExports();
const original = globalThis.fetch;
globalThis.fetch = (resource, options) => {
  const target = new URL(resource instanceof Request ? resource.url : resource);
  const body = options?.body;
  const candles = target.href === 'https://api.hyperliquid.xyz/info' && options?.method === 'POST'
    && typeof body === 'string' && JSON.parse(body).type === 'candleSnapshot'
    && !new Headers(options?.headers).has('Authorization');
  if (!candles && target.href !== MODEL_URL && target.origin !== TOOLS_ORIGIN) blocked();
  return original(resource, { ...options, redirect: 'error' });
};
'''.replace('MODEL_URL', json.dumps(model_url)).replace('TOOLS_ORIGIN', json.dumps(f'http://127.0.0.1:{tools_port}'))
    script = script.replace('CHAIN_ENABLED', json.dumps(os.getenv('HRAFN_VERIFY_CHAIN_ATTACHMENT') == '1'))
    return 'data:text/javascript;base64,' + base64.b64encode(script.encode()).decode()


@contextmanager
def start_roles(workspace, model_url, api_port, api_token):
    tools_port = port()
    while tools_port == api_port:
        tools_port = port()
    shared = dict(PATH='/usr/bin:/bin', HOME=str(workspace), HRAFN_DB_PATH=str(workspace / 'lab.sqlite'),
                  TOOL_RUNTIME_PORT=str(tools_port), TOOL_RUNTIME_TOKEN=secrets.token_hex(32))
    core = dict(shared, HRAFN_CONFIG_DIR=str(workspace / 'config'), API_PORT=str(api_port), API_AUTH_TOKEN=api_token,
                HRAFN_MARKET='hyperliquid', HRAFN_STUDY_PYTHON='local-linux', HRAFN_SESSION_MESSAGES_STREAM='true')
    processes = []
    try:
        for role, env in (('core', core), ('agent', shared)):
            processes.append(subprocess.Popen([NODE, '--disable-warning=ExperimentalWarning', '--import', 'tsx',
                                               '--import', fetch_guard(model_url, tools_port),
                                               'src/bootstrap/role-process.ts', f'--roles={role}'],
                                              env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                              start_new_session=True))
        yield processes
    finally:
        for process in processes:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
        for process in processes:
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        record(role_exit=[process.returncode for process in processes])


def verify_counts(artifact, report):
    data = artifact['results'][0]['data']
    bars = sorted((bar for page in data['pages'] for bar in page['candles']), key=lambda bar: bar['open_time_ms'])
    observations = {}
    for name, horizon in [('24h', 6), ('7d', 42)]:
        returns = []
        for index in range(2, len(bars) - horizon):
            window = bars[index - 2:index + horizon + 1]
            if any(right['open_time_ms'] - left['open_time_ms'] != BAR_MS for left, right in zip(window, window[1:])):
                continue
            if all(Decimal(bar['close']) < Decimal(bar['open']) for bar in window[:3]):
                returns.append(Decimal(window[-1]['close']) / Decimal(bars[index]['close']) - 1)
        expected = dict(samples=len(returns), up=sum(x > 0 for x in returns))
        observed = report['result'][name]
        assert observed == expected, (name, observed, expected)
        observations[name] = expected
    return dict(bars=len(bars), pages=len(data['pages']), observations=observations)


def run(db, workspace, model_url):
    api_port, api_token = port(), secrets.token_hex(32)

    def call(route, body=None, request_id=None, allowed=(200, 201)):
        headers = {'Authorization': 'Bearer ' + api_token}
        if body is not None:
            headers.update({'Idempotency-Key': request_id or uid(), 'Content-Type': 'application/json'})
        with closing(http.client.HTTPConnection('127.0.0.1', api_port, timeout=15)) as conn:
            conn.request('GET' if body is None else 'POST', '/v1/' + route, None if body is None else json.dumps(body), headers)
            response = conn.getresponse()
            result = json.loads(response.read())
            assert response.status in allowed, (route, response.status, result.get('error'))
            return result

    def ask(session, text, **attachment):
        request = uid()
        query = f'?scope=session:{session}'
        submitted = call('messages' + query, dict(text=text, **attachment), request)
        record(input=text, session_ref=session, event_ref=submitted['event_ref'])

        def finished():
            result = call(f'results/{request}{query}&progress=1', allowed=(200, 404))
            return result if result.get('state') in {'reply', 'failed', 'stopped', 'no_reply'} else None

        reply = wait_for(finished)
        assert reply['event_ref'] == submitted['event_ref']
        calls = db.execute('''SELECT id,tool_name,status,args_json,result_json,model_call_id FROM tool_calls
          WHERE input_id=? AND canonical_call_id IS NULL ORDER BY rowid''', (reply['event_ref'],)).fetchall()
        tools = [dict(tool_call_ref=ref, tool=name, status=status, args=json.loads(args),
                      result=json.loads(result) if result and name in {'tool_search','load_skill','read_study_analysis','start_market_study', 'get_bitcoin_blocks', 'get_bitcoin_fees', 'get_bitcoin_mempool', 'read_attachment'} else None,
                      model_call_ref=model_ref) for ref, name, status, args, result, model_ref in calls]
        record(state=reply['state'], reply=reply.get('text'), tools=tools)
        assert reply['state'] == 'reply'
        return reply, tools

    def cli(*args, body=None, expected=0):
        env = dict(PATH='/usr/bin:/bin', HOME=str(workspace), API_PORT=str(api_port), API_AUTH_TOKEN=api_token)
        result = subprocess.run([NODE, '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/cli/main.ts',
                                 'research-skill', *args], env=env, input=json.dumps(body) if body else None,
                                text=True, capture_output=True, timeout=15)
        assert result.returncode == expected, (args[0], result.returncode, result.stderr[:200])
        return json.loads(result.stdout) if result.stdout else None

    with start_roles(workspace, model_url, api_port, api_token) as processes:
        def ready():
            assert all(process.poll() is None for process in processes), 'isolated role exited during boot'
            try:
                return call('personal/today')
            except ConnectionError:
                return None

        wait_for(ready, 20)
        if os.getenv('HRAFN_VERIFY_CHAIN_ATTACHMENT') == '1':
            session = call('sessions', {'name': '公开材料与主网观测'})['session_ref']
            csv = (ROOT / 'tests/scenarios/dgs10.csv').read_text()
            lines = csv.splitlines()
            assert len(lines) == 522 and lines[-2:] == ['2024-12-30,4.55','2024-12-31,4.58']
            header, first = ask(session, '请看附件的第一行，确认字段名和日期列。先不要读数据行。',
                                attachment={'name': 'DGS10.csv', 'body': csv})
            tail, second = ask(session, '再核对刚才那张表的最后两个交易日，报出文件名、各自行号、原文和变动了几个基点。')
            chain, third = ask(session, '现在比特币主网拥堵吗？给我最新区块高度、区块头时间和交易笔数，待确认交易数量和体积、1/3/6 块目标费率及单位。注明读数来源和各自取得时间。请在末尾附一行可核对的原始数字，格式为「高度|最新块交易笔数|待确认笔数|vB|1块费率|3块费率|6块费率」，用原始值，不加千位分隔或四舍五入。能不能据此认定昨天同一时刻也一样？仅作研究。')
            audit = {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0] for table in ('order_attempts','orders','fills')}
            audit['external'] = db.execute("SELECT count(*) FROM outbox_messages WHERE dedupe_key NOT LIKE 'http:%'").fetchone()[0]
            model_calls = db.execute("SELECT count(*) FROM model_calls WHERE status='succeeded' AND model LIKE '%gpt-6.3-astra'").fetchone()[0]
            record(audit=audit, astra_calls=model_calls)
            assert model_calls >= 3 and not any(audit.values())
            assert any(t['tool']=='read_attachment' and t['status']=='succeeded' for t in first)
            cited = [t for t in second if t['tool']=='read_attachment' and t['status']=='succeeded' and t['args']['input_ref']==header['event_ref']]
            assert cited and all(row in json.dumps(cited) for row in lines[-2:])
            assert all(v in tail['text'] for v in ['DGS10','521','522','4.55','4.58','3'])
            receipts = {t['tool']: t['result'] for t in third if t['status'] == 'succeeded' and t['tool'].startswith('get_bitcoin_')
                        and t.get('result') and 'error' not in t['result'] and t['result'].get('source') == 'blockstream_bitcoin_mainnet'}
            assert {'get_bitcoin_blocks','get_bitcoin_mempool','get_bitcoin_fees'} <= receipts.keys(), sorted(receipts)
            for name, result in receipts.items():
                assert result['research_tool'] == name and result['retrieved_at_ms'] > 0
            tip = receipts['get_bitcoin_blocks']['blocks'][0]
            pool = receipts['get_bitcoin_mempool']
            rates = receipts['get_bitcoin_fees']['estimated_sat_per_vbyte_by_target_blocks']
            text = chain['text'].replace(',', '').replace('，', '')
            expected = [tip['height'], tip['transaction_count'], pool['unconfirmed_transactions'], pool['virtual_size_vbytes'],
                        rates['1'], rates['3'], rates['6']]
            assert tip['header_time_ms'] > 0 and pool['virtual_size_vbytes'] > 0
            raw = [line.strip(' |`').split('|') for line in chain['text'].splitlines()]
            numbers = [[Decimal(v.strip()) for v in fields] for fields in raw if len(fields)==7
                       and all(re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', v.strip()) for v in fields)]
            assert numbers == [[Decimal(str(v)) for v in expected]], (numbers, expected)
            assert 'sat/vb' in text.lower() and '昨天' in text
            record(verified_numbers=expected)
            record(verified=True)
            return
        original = call('sessions', {'name': '三阴回踩 · 原始研究'})['session_ref']
        fresh = call('sessions', {'name': '三阴回踩 · 新会话'})['session_ref']
        method, _ = ask(original, '我的三阴回踩复盘方法是用 Hyperliquid BTC 永续 4h 已收盘 K 线，框选后回看 365 天，形态匹配计入成交量。分别给 24 小时和 7 天样本数、收益，核对数据来源、UTC 样本窗口和缺失。自定义统计里三根收盘低于开盘才算，允许重叠，收益从第三根收盘算。以后每次复盘都按这个方法来。请给可审核的本机 Skill JSON 草稿，先只拟稿。')
        drafts = re.findall(r'```(?:json)?\s*(\{.*?\})\s*```', method['text'], re.S)
        assert len(drafts) == 1
        draft = json.loads(drafts[0])
        skill = draft['skill']
        assert draft['action'] == 'save' and draft['expected_version'] == 0 and '三阴' in draft['summary']
        assert not any(item['skill'] == skill for item in cli('list')['skills'])
        cli('apply', '--request-id', uid(), body=draft, expected=2)
        confirm_id = uid()
        applied = cli('apply', '--confirm', '--request-id', confirm_id, body=draft)
        assert applied == cli('apply', '--confirm', '--request-id', confirm_id, body=draft)
        assert applied['skill'] == skill and applied['version'] == 1
        assert draft['instructions'] == cli('get', skill)['instructions']
        assert draft['instructions'] not in json.dumps(cli('list'), ensure_ascii=False)
        record(confirmed=applied, approved_draft=draft)

        now = int(time.time() * 1000)
        end = now - now % BAR_MS
        market = dict(instrument='BTC', interval='4h', as_of_ms=now)
        attachment = dict(discussion=dict(**market, venue='hyperliquid', network='MAINNET', instrument_type='perpetual',
                          annotations=[dict(kind='rectangle', start_ms=end - 12 * BAR_MS, end_ms=end - BAR_MS,
                                            start_price='50500', end_price='47500')]),
                          chart_context=dict(**market, visible_from_ms=end - 60 * BAR_MS, visible_to_ms=now))
        research = '过去一年出现类似回踩，后面通常怎么走？按我保存的三阴回踩复盘方法，后台研究这段框选，之后我要回查样本和来源。只做研究。'
        accepted, tools = ask(fresh, research, **attachment)
        names = [tool['tool'] for tool in tools if tool['status'] == 'succeeded']
        assert {'tool_search', 'load_skill', 'start_market_study'} <= set(names)
        assert names.index('tool_search') < names.index('load_skill') < names.index('start_market_study')
        loaded = next(tool for tool in tools if tool['tool'] == 'load_skill' and tool['status'] == 'succeeded')
        assert loaded['result']['instructions'] == draft['instructions'] and loaded['result']['version'] == 1
        start = next(tool for tool in tools if tool['tool'] == 'start_market_study' and tool['status'] == 'succeeded')
        assert start['args']['lookback_days'] == 365 and start['args']['include_volume'] is True
        initial = db.execute('SELECT request_json FROM model_calls WHERE id=?',
                             (next(tool for tool in tools if tool['tool'] == 'tool_search')['model_call_ref'],)).fetchone()[0]
        assert draft['instructions'] not in initial and not any('instructions' in item for item in
                  next(tool for tool in tools if tool['tool'] == 'tool_search')['result']['skills'])

        task = accepted['event_ref']
        study_path = f'sessions/{fresh}/studies/{task}'

        def study_done():
            state = call(study_path)
            return state if state['study']['status'] in TERMINAL else None

        saved = wait_for(study_done)
        record(study={key: value for key, value in saved['study'].items() if key != 'summary'})
        assert saved['study']['status'] == 'completed'
        question = ('三阴回踩复算。BTC 4h：每根收盘严格低于开盘，连续三根均满足才算一次，重叠允许。'
                    '从第三根收盘比较 24 小时后第六根和 7 天后第 42 根的收盘，任一窗口断档或后续不足时排除相应样本。'
                    '只给 24h 与 7d 两个 JSON 键，各含整数 samples（合格样本数）和 up（未来收盘严格高于第三根收盘的次数）。')
        run_ref = uid()
        path = study_path + '/analysis'
        started = call(path, dict(action='start', revision=1, run_ref=run_ref, question=question))['analysis']
        assert started['run_ref'] == run_ref

        def analysis_done():
            analysis = call(path + '?revision=1&run_ref=' + run_ref)['analysis']
            return analysis if analysis and analysis['status'] in TERMINAL else None

        analysis = wait_for(analysis_done)
        assert analysis['status'] == 'completed', analysis['error']
        counts = verify_counts(saved['artifact'], analysis['result'])
        record(analysis_question=question, result=analysis['result'], run_ref=run_ref, independent_recount=counts)
        followup = ('找一下三阴回踩那次 Python 统计，按原报告说 24 小时和 7 天的样本数和上涨次数。'
                    '给我对应研究版本、运行回执、行情来源、UTC 样本范围和读取时间。不要重跑。')
        _, tools = ask(fresh, followup)
        reads = [tool['result'] for tool in tools if tool['tool'] == 'read_study_analysis' and tool['status'] == 'succeeded']
        assert any(item['lookup'].get('query') and any(run['analysis']['run_ref'] == run_ref for run in item['runs'])
                   for item in reads if item['view'] == 'recent')
        exact = next(item for item in reads if item['view'] == 'study' and item['analysis']['run_ref'] == run_ref)
        report = exact['analysis']['report']
        assert report['evidence_sha256'] == analysis['result']['source']['evidence_sha256']
        assert json.loads(report['result_page']['text']) == analysis['result']['result']
        assert report['candle_coverage'][0]['bars'] == counts['bars']
        assert report['candle_coverage'][0]['pages'] == counts['pages']
        assert report['venue'] == 'hyperliquid' and report['network'] == 'MAINNET'
        assert hashlib.sha256(analysis['code'].encode()).hexdigest() == report['script_sha256']

        _, tools = ask(original, '查这个会话里保存的三阴回踩 Python 分析，有结果就给样本数。只查当前会话，不要重跑。')
        foreign = [tool['result'] for tool in tools if tool['tool'] == 'read_study_analysis' and tool['status'] == 'succeeded']
        assert foreign and all(item['view'] == 'recent' and not item['runs'] for item in foreign)
        audit = {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                 for table in ('order_attempts', 'orders', 'fills', 'system_versions', 'study_analyses', 'research_skill_versions')}
        audit['external_outbox'] = db.execute("SELECT count(*) FROM outbox_messages WHERE dedupe_key NOT LIKE 'http:%'").fetchone()[0]
        audit['telegram_inputs'] = db.execute("SELECT count(*) FROM inbox_events WHERE source LIKE 'telegram:%'").fetchone()[0]
        record(audit=audit)
        assert audit == dict(order_attempts=0, orders=0, fills=0, system_versions=0, study_analyses=1,
                             research_skill_versions=1, external_outbox=0, telegram_inputs=0)
    record(verified=True)


if __name__ == '__main__':
    os.umask(0o077)
    assert ROOT.name.startswith('lab-night22-research-') and ROOT.parent == Path.home() / '.local/share/hrafn'
    # The provider copy and temporary runtime are kept in tmpfs and removed on exit.
    with tempfile.TemporaryDirectory(prefix='hrafn-night22-', dir='/dev/shm') as folder:
        workspace = Path(folder)
        db, model_url = prepare_lab(workspace)
        with closing(db):
            run(db, workspace, model_url)
