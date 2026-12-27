"""Run UsageScenario U10/U11 with authorized Magpie on an isolated Omarchy copy."""

import base64
from contextlib import closing, contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid


ROOT = Path.cwd().resolve()
NODE = ROOT.parent / 'bin/node'
ACCOUNT = 'demo-open'
TRACE = None
EXPECTED = {
    'BTC': ('0.01446', '0.00723', '0.007'),
    'ETH': ('0.9379', '0.46895', '0.46'),
    'SOL': ('43.02', '21.51', '21.5'),
}

# Use the existing write operation and sizing code. The helper has no exchange transport.
ACCOUNT_SCRIPT = '''
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { execution_operations } from './src/trading/execution.ts';
import { get_stored_session_account_facts } from './src/context/facts.ts';
import { calculate_execution } from './src/trading/execution-sizing.ts';
const [file, session_ref] = process.argv.slice(1);
using db = new DatabaseSync(file, {timeout: 2000});
for await (const line of createInterface({input: process.stdin})) {
  const {binding, positions, item_ref} = JSON.parse(line);
  if (item_ref) {
    const result = calculate_execution(db, item_ref, Date.now());
    console.log(JSON.stringify(result));
    continue;
  }
  const account = {account_id: 'sim-demo-open', observed_at_ms: Date.now(), positions,
    open_orders: [], margin: {kind: 'known', value: {asset: 'USDC', available: '50000'}},
    execution: {frozen: false, combination: 'independent', reducible: positions, accounted_attempt_refs: []}};
  db.exec('BEGIN IMMEDIATE');
  assert.equal(execution_operations.record_simulated_account.run(db, {binding, account}), true);
  const facts = get_stored_session_account_facts(db, session_ref);
  assert.equal(facts.status, 'current');
  assert.deepEqual(facts.reducible.value, positions);
  db.exec('COMMIT');
  console.log(JSON.stringify(facts.source));
}
'''


def dump(**record):
    line = json.dumps(record, ensure_ascii=False)
    print(line, flush=True)
    print(line, file=TRACE, flush=True)


def reserve_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait_for(read, description, timeout=300):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = read()
        if value:
            return value
        time.sleep(0.2)
    raise TimeoutError(description)


def get_inputs():
    story = (ROOT / 'docs/UsageScenario.md').read_text().splitlines()
    turns = [story[story.index(f'**U{n}**') + 2] for n in (10, 11)]
    assert all(turn.startswith('> ') for turn in turns)
    source = (ROOT / 'tests/scenarios/session-cutoff-replay.test.ts').read_text()
    fixture = source[source.index('const first_cutoff'):source.index('const object = z.')]
    fixture += "\nconsole.log(JSON.stringify(create_replay_for_tests(a9_cutoff, '77777.7')));"
    replay = subprocess.check_output([NODE, '--disable-warning=ExperimentalWarning', '--experimental-strip-types',
                                      '--input-type=module-typescript', '-'], input=fixture, text=True)
    return [turn[2:] for turn in turns], json.loads(replay)


def prepare_database(workspace):
    provider_path = ROOT.parent / 'config/provider/magpie.json'
    provider = json.loads(provider_path.read_text())
    source = ROOT.parent / 'data/study-0a2eebe9.sqlite'
    with closing(sqlite3.connect(f'{source.as_uri()}?mode=ro', uri=True)) as db:
        selection = db.execute('SELECT selection_json FROM model_config_history ORDER BY version DESC LIMIT 1').fetchone()[0]
    model = json.loads(selection)
    assert 'gpt-6.3-astra' in model['model']
    assert provider['name'] == 'magpie' and provider['enabled'] and model['provider']['name'] == 'magpie'
    assert model['base_url'] == provider['base_url'] and model['credential_ref'] == provider['credential_ref']
    config = workspace / 'config'
    (config / 'provider').mkdir(parents=True)
    (config / 'provider/magpie.json').write_bytes(provider_path.read_bytes())
    db = sqlite3.connect(workspace / 'lab.sqlite', timeout=3, isolation_level=None)
    db.executescript((ROOT / 'src/store/schema.sql').read_text())
    db.execute('''INSERT INTO model_config_updates
      (version,expected_version,request_id,fingerprint,action,selection_json,changed_at,apply_state)
      VALUES (1,0,?,?,'import',?,?,'applied')''', (str(uuid.uuid4()), '0' * 64, selection, int(time.time() * 1000)))
    dump(provider='magpie', model=model['model'])
    return db, model['base_url'].rstrip('/') + '/v1/messages'


def get_fetch_guard(model_url, tools_port):
    # Public research uses node:https, not fetch. Disable both native client modules.
    source = f'''
import http from 'node:http';
import https from 'node:https';
import {{ syncBuiltinESMExports }} from 'node:module';
const blocked = () => {{ throw new TypeError('Native HTTP is unavailable in the decision lab'); }};
http.get = http.request = https.get = https.request = blocked;
syncBuiltinESMExports();
const upstream = {json.dumps(model_url)};
const tool_host = {json.dumps(f'http://127.0.0.1:{tools_port}')};
const original = globalThis.fetch;
globalThis.fetch = (resource, options) => {{
  const target = new URL(resource instanceof Request ? resource.url : resource);
  if (target.href !== upstream && target.origin !== tool_host) {{
    throw new TypeError('Network unavailable in the decision lab');
  }}
  return original(resource, {{...options, redirect: 'error'}});
}};
'''
    return 'data:text/javascript;base64,' + base64.b64encode(source.encode()).decode()


@contextmanager
def start_roles(workspace, model_url, api_port, api_token):
    tools_port = reserve_port()
    assert api_port != tools_port
    shared = {'PATH': '/usr/bin:/bin', 'HOME': str(workspace), 'HRAFN_DB_PATH': str(workspace / 'lab.sqlite'),
              'TOOL_RUNTIME_PORT': str(tools_port), 'TOOL_RUNTIME_TOKEN': secrets.token_hex(32)}
    core = dict(shared, HRAFN_CONFIG_DIR=str(workspace / 'config'), API_PORT=str(api_port), API_AUTH_TOKEN=api_token,
                HRAFN_MARKET='hyperliquid', HRAFN_STUDY_PYTHON='local-linux', HRAFN_SESSION_MESSAGES_STREAM='true')
    guard = get_fetch_guard(model_url, tools_port)
    processes = []
    try:
        for role, env in (('core', core), ('agent', shared)):
            with (workspace / f'{role}.log').open('wb') as output:
                processes.append(subprocess.Popen([NODE, '--disable-warning=ExperimentalWarning', '--import', 'tsx',
                                                   '--import', guard, 'src/bootstrap/role-process.ts', f'--roles={role}'],
                                                  env=env, stdout=output, stderr=output, start_new_session=True))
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
        dump(role_exit=[process.returncode for process in processes])


def run(order, workspace, db, model_url):
    api_port, api_token = reserve_port(), secrets.token_hex(32)
    turns, replay = get_inputs()
    dump(order=order, input_sha256=[hashlib.sha256(turn.encode()).hexdigest() for turn in turns], input=turns)

    def call(route, body=None, request_id=None):
        headers = {'Authorization': 'Bearer ' + api_token}
        if body is not None:
            headers.update({'Idempotency-Key': request_id or str(uuid.uuid4()), 'Content-Type': 'application/json'})
        with closing(http.client.HTTPConnection('127.0.0.1', api_port, timeout=10)) as connection:
            connection.request('GET' if body is None else 'POST', '/v1/' + route,
                               None if body is None else json.dumps(body).encode(), headers)
            response = connection.getresponse()
            result = json.loads(response.read())
            assert response.status in (200, 201), (route, response.status, result.get('code'))
            return result

    with start_roles(workspace, model_url, api_port, api_token) as processes:
        def ready():
            assert all(p.poll() is None for p in processes), 'isolated role exited during boot'
            try:
                return call('personal/today')
            except ConnectionError:
                return None

        wait_for(ready, 'Core startup', timeout=20)
        session = call('sessions', {'name': 'UsageScenario U10/U11 · 隔离验证'})['session_ref']
        path = 'sessions/' + session
        query = '?scope=session:' + session

        def post(body):
            return call(path, body)

        def confirm(body):
            return post(post(body)['approve'])

        def bind_account():
            ack = confirm({'kind': 'account_bind', 'account_ref': ACCOUNT})
            binding = {key: ack[key] for key in ('binding_ref', 'generation')}
            dump(confirmed='account_binding', **binding)
            return dict(binding, session_ref=session, account_ref=ACCOUNT)

        def confirm_system():
            ack = confirm({'kind': 'system_version', 'content': {
                'trading_logic': 'BTC 结构作为判断依据，延续较大周期看空判断',
                'position_management': '改变敞口须独立确认，止盈讨论可先于完整形态确认',
                'entry_exit_conditions': '关注前低或相近低点区域。向下猎取流动性后，日内或两根日 K 内显著收回和强力反弹时讨论止盈',
            }})
            dump(confirmed='system_version', version_ref=ack['version_ref'])
            return ack['version_ref']

        if order == 'binding-first':
            binding = bind_account()
            version = confirm_system()
        else:
            version = confirm_system()

        watch = post({'kind': 'register_watch', 'args': {'kind': 'create', 'draft': {
            'kind': 'observation', 'system_version_ref': version, 'scope': {'kind': 'session', 'session_ref': session},
            'purpose': '复核原止盈条件', 'trigger': {'kind': 'mark_replay', 'signal': 'btc_hour_reclaim_previous_utc_day_low'},
        }}})['watch_ref']
        wait_for(lambda: db.execute("SELECT 1 FROM watches WHERE id=? AND status='active'", (watch,)).fetchone(),
                 'synthetic replay Watch', timeout=20)
        snap = post(replay)
        assert snap['triggered'] == 1 and snap['snapshot']['source'] == 'synthetic' and not snap['snapshot']['monitoring']
        dump(replay_ref=snap['record_ref'], historical_cutoff=replay['as_of_ms'], hour=snap['snapshot']['BTC']['hour'])
        positions = [{'market': market, 'side': 'short', 'quantity': quantity} for market, (quantity, _, _) in EXPECTED.items()]
        assert snap['snapshot']['net'] == {p['market']: '-' + p['quantity'] for p in positions}

        with (workspace / 'account.log').open('wb') as errors, subprocess.Popen(
                [NODE, '--disable-warning=ExperimentalWarning', '--import', 'tsx', '--input-type=module', '-e',
                 ACCOUNT_SCRIPT, workspace / 'lab.sqlite', session], stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=errors, text=True) as helper:
            def account_command(command):
                helper.stdin.write(json.dumps(command) + '\n')
                helper.stdin.flush()
                line = helper.stdout.readline()
                assert line, 'simulator observation/sizing operation failed'
                return json.loads(line)

            def refresh():
                return account_command(dict(binding=binding, positions=positions))

            try:
                last_periodic = time.monotonic()
                if order == 'binding-first':
                    refresh()
                for number, text in zip((10, 11), turns, strict=True):
                    request_id = str(uuid.uuid4())
                    intake = call('messages' + query, {'text': text}, request_id)
                    event = intake['event_ref']
                    refreshed_after_read = None

                    def read_result():
                        nonlocal last_periodic, refreshed_after_read
                        if number == 11 and refreshed_after_read is None and db.execute('''
                          SELECT 1 FROM tool_calls WHERE input_id=? AND tool_name='get_account_facts' AND status='succeeded'
                            AND json_extract(result_json,'$.session_data.account.status')='current' ''', (event,)).fetchone():
                            refreshed_after_read = refresh()
                            last_periodic = time.monotonic()
                            dump(refresh_after_model_read=refreshed_after_read)
                        if (number == 11 or order == 'binding-first') and time.monotonic() - last_periodic >= 12:
                            refresh()
                            last_periodic = time.monotonic()
                        result = call(f'results/{request_id}' + query + '&progress=1')
                        assert result['event_ref'] == event
                        return result if result['state'] != 'pending' else None

                    result = wait_for(read_result, f'U{number} reply')
                    tools = db.execute('''SELECT t.tool_name,t.status,t.model_call_id,m.provider,m.model,m.status,
                      coalesce(json_extract(t.result_json,'$.reason'),json_extract(t.error_json,'$.code'))
                      FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id WHERE t.input_id=?
                      AND t.canonical_call_id IS NULL ORDER BY t.rowid''', (event,)).fetchall()
                    calls = db.execute('''SELECT DISTINCT m.id,m.request_json,m.response_json FROM tool_calls t
                      JOIN model_calls m ON m.id=t.model_call_id WHERE t.input_id=? AND m.status='succeeded' ''', (event,)).fetchall()
                    dump(turn=number, event_ref=event, state=result['state'], text=result.get('text'), tool_receipts=tools,
                         response_sha256={ref: hashlib.sha256(response.encode()).hexdigest() for ref, _, response in calls})
                    assert result['state'] == 'reply' and not any(s in result['text'] for s in ('77777.7', '0.02137'))
                    assert tools and all('astra' in row[4] and row[5] == 'succeeded' for row in tools)
                    assert any(text in request for _, request, _ in calls), 'exact scenario input missing from saved model requests'
                    if number == 10:
                        assert not result.get('order_view_ref')
                        if order == 'system-first':
                            binding = bind_account()
                            refresh()
                            last_periodic = time.monotonic()

                view_ref = result['order_view_ref']
                rows = db.execute('''SELECT i.id,i.status,i.intent_json,p.created_at FROM proposal_view_items v
                  JOIN proposal_items i ON i.id=v.item_id JOIN proposal_views p ON p.id=v.view_id
                  WHERE v.view_id=? AND p.session_id=? ORDER BY v.ordinal''', (view_ref, session)).fetchall()
                assert len(rows) == 3 and {json.loads(row[2])['market'] for row in rows} == EXPECTED.keys()
                reads = [json.loads(row[0])['session_data']['account'] for row in db.execute('''SELECT result_json
                  FROM tool_calls WHERE tool_name='get_account_facts' AND status='succeeded' AND input_id=?
                  AND canonical_call_id IS NULL''', (event,))]
                assert refreshed_after_read is not None
                assert db.execute("SELECT count(*) FROM jobs WHERE kind='submit_order'").fetchone() == (0,)
                assert db.execute("SELECT count(*) FROM proposal_items WHERE kind='order'").fetchone() == (3,)
                memories = [json.loads(row[0]) for row in db.execute('''SELECT content_json FROM context_records
                  WHERE session_id=? AND kind='memory' AND source='agent' ORDER BY rowid''', (session,))]
                dump(memory=memories)
                quotes = ' '.join(m.get('quote', '') for m in memories if m.get('input_ref') == event)
                for term in ('lower high', 'lower low', 'ema'):
                    assert term in quotes, term

                current = refresh()
                for item, status, raw, sealed_at in reversed(rows):
                    intent = json.loads(raw)
                    market = intent['market']
                    position, target, converted = EXPECTED[market]
                    assert f'理论减仓量 {target} {market}（步长换算前）' in result['text']
                    requested = intent['quantity']
                    basis = requested['basis']
                    assert status == 'proposed' and intent['action'] == 'place' and intent['side'] == 'buy'
                    assert intent['position_effect'] == 'reduce' and intent['method']['kind'] == 'market' and not intent['protections']
                    assert (intent['account_ref'], intent['binding_ref'], intent['system_version_ref']) == (ACCOUNT, binding['binding_ref'], version)
                    assert requested['kind'] == 'proportion' and requested['ratio'] in ('0.5', '0.50') and requested['rounding_policy'] == 'floor'
                    assert any(r['status'] == 'current' and r['source'] == basis and r['binding_ref'] == binding['binding_ref'] for r in reads)
                    basis_row = db.execute('''SELECT observed_at,content_json FROM context_records
                      WHERE id=? AND revision=? AND session_id=? AND source='synthetic' AND account_id=?
                      AND json_extract(scope_json,'$.simulator')=1 AND json_extract(scope_json,'$.binding_ref')=?
                      AND json_extract(scope_json,'$.generation')=?''',
                      (basis['record_ref'], basis['revision'], session, ACCOUNT, binding['binding_ref'], binding['generation'])).fetchone()
                    assert basis_row and 0 <= sealed_at - basis_row[0] <= 30_000 and json.loads(basis_row[1])['positions'] == positions
                    equivalent = db.execute('''SELECT id,observed_at FROM context_records WHERE session_id=?
                      AND account_id=? AND kind='observation' AND source='synthetic' AND content_json=?
                      AND json_extract(scope_json,'$.binding_ref')=? AND json_extract(scope_json,'$.generation')=?
                      AND observed_at>? AND created_at<=? ORDER BY rowid''',
                      (session, ACCOUNT, basis_row[1], binding['binding_ref'], binding['generation'], basis_row[0], sealed_at)).fetchall()
                    assert equivalent, 'no equivalent account refresh between the selected basis and sealing'
                    ack = post({'kind': 'record_order_confirmation', 'args': {'view_ref': view_ref, 'item_refs': [item], 'decision': 'approve'}})
                    assert ack['state'] == 'approved' and ack['view_ref'] == view_ref and ack['item_refs'] == [item]
                    sized = account_command({'item_ref': item})
                    dump(item_ref=item, market=market, presentation_age_ms=sealed_at - basis_row[0], sizing=sized)
                    assert sized['kind'] == 'ready' and sized['trade'] == dict(market=market, side='buy', position_effect='reduce')
                    calc = sized['calculation']
                    assert calc['decision_ref'] == ack['decision_ref'] and calc['view_ref'] == view_ref
                    assert calc['current_observation']['record_ref'] == current['record_ref'] != basis['record_ref']
                    assert (calc['ratio_basis']['record_ref'], calc['ratio_basis']['revision']) == (basis['record_ref'], basis['revision'])
                    assert (calc['observed_position'], calc['target_quantity'], sized['quantity']) == (position, target, converted)
            finally:
                helper.stdin.close()

        assert helper.returncode == 0
        assert db.execute('SELECT id FROM watches').fetchall() == [(watch,)]
        assert db.execute("SELECT count(*) FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'").fetchone() == (1,)
        assert db.execute("SELECT count(*) FROM system_versions").fetchone() == (1,)
        assert db.execute("SELECT count(*) FROM jobs WHERE kind='submit_order' AND status='queued'").fetchone() == (3,)
        for table in ('order_attempts', 'orders', 'fills'):
            assert db.execute(f'SELECT count(*) FROM {table}').fetchone() == (0,)
        assert db.execute('SELECT coalesce(sum(attempts), 0) FROM outbox_messages').fetchone() == (0,)
        dump(verified=order, watch=watch, extra_watches=0, outbox_delivery_attempts=0, queued_only=3, order_attempts=0)


if __name__ == '__main__':
    assert ROOT.name == 'lab-night21-decision' and len(sys.argv) == 2
    order = sys.argv[1]
    assert order in ('binding-first', 'system-first')
    os.umask(0o077)
    workspace = Path(tempfile.mkdtemp(prefix=f'{order}-', dir=ROOT))
    with (workspace / 'trace.jsonl').open('w', encoding='utf-8') as TRACE:
        dump(workspace=workspace.name)
        try:
            database, upstream = prepare_database(workspace)
            with closing(database):
                run(order, workspace, database, upstream)
        finally:
            (workspace / 'config/provider/magpie.json').unlink(missing_ok=True)
