"""Observe one natural public BTC best-bid crossing in a private HTTP session on Omarchy."""
import http.client
import json
import os
import runpy
import secrets
import signal
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path


def main(workspace):
    lab = runpy.run_path('ops/verify-research-runtime.py')
    assert Path.cwd().parent == Path.home() / '.local/share/hrafn'
    assert Path.cwd().name.startswith('verify-')
    db, _ = lab['prepare_lab'](workspace)
    record, uid, wait_for = lab['record'], lab['uid'], lab['wait_for']
    port = lab['port']()
    tools = lab['port']()
    while port == tools:
        tools = lab['port']()
    local = secrets.token_hex(32)
    shared = dict(PATH='/usr/bin:/bin', HOME=str(workspace), HRAFN_DB_PATH=str(workspace / 'lab.sqlite'),
                  TOOL_RUNTIME_PORT=str(tools), TOOL_RUNTIME_TOKEN=secrets.token_hex(32))
    core = dict(shared, HRAFN_CONFIG_DIR=str(workspace / 'config'), API_PORT=str(port), API_AUTH_TOKEN=local,
                HRAFN_MARKET='hyperliquid', HRAFN_SESSION_MESSAGES_STREAM='true')
    processes = []

    def call(path, data=None):
        headers = {'Authorization': 'Bearer ' + local}
        if data is not None:
            headers.update({'Content-Type': 'application/json', 'Idempotency-Key': uid()})
        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=10)) as conn:
            conn.request('POST' if data is not None else 'GET', '/v1/' + path, json.dumps(data) if data is not None else None, headers)
            response = conn.getresponse()
            body = json.loads(response.read())
            assert response.status in (200, 201), (response.status, body.get('error'))
            return body

    def ready():
        assert all(p.poll() is None for p in processes)
        try:
            return call('personal/today')
        except ConnectionError:
            return None

    def latest():
        row = db.execute("SELECT content_json FROM context_records WHERE kind='receipt' AND source='core:market-watch' ORDER BY rowid DESC LIMIT 1").fetchone()
        if row:
            sample = json.loads(row[0]).get('sample', {})
            if sample.get('kind') == 'best_bid' and sample.get('status') == 'current':
                return sample

    def get_event():
        assert all(p.poll() is None for p in processes)
        return db.execute("SELECT id,payload_json FROM inbox_events WHERE source='core:market-watch' ORDER BY rowid LIMIT 1").fetchone()

    try:
        for role, env in (('core', core), ('agent', shared)):
            processes.append(subprocess.Popen([lab['NODE'], '--import', 'tsx', 'src/bootstrap/role-process.ts', '--roles=' + role],
                                             env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True))
        wait_for(ready, 30)
        sid = call('sessions', {'name': '主网买一自然穿越实验'})['session_ref']
        path = 'sessions/' + sid
        draft = call(path, {'kind': 'system_version', 'content': {'trading_logic': '只观察 BTC 永续买一，命中时回看 15 分钟 K 线并在图上标出观察线，解释触发和证据限制。',
                      'entry_exit_conditions': '只讨论公开买一，不以成交价替代。', 'position_management': '不执行交易。'}})
        version = call(path, draft['approve'])['version_ref']

        def register(price, direction, line=None):
            return call(path, {'kind': 'register_watch', 'args': {'kind': 'create', 'draft': {
                'kind': 'observation', 'system_version_ref': version, 'scope': {'kind': 'session', 'session_ref': sid},
                'purpose': '买一首次穿越时回到当前会话，说明阈值、前后买一和时刻，并在 BTC 15m 原图上画水平观察线，不交易。',
                'trigger': {'kind': 'price_cross', 'instrument': 'BTC', 'price': str(price), 'direction': direction,
                            'once': True, 'cooldown_ms': 0, **({'line': line} if line else {})}}}})['watch_ref']

        register(1, 'down')
        sample = wait_for(latest, 110)
        price = int(float(sample['price']))
        assert price > 10
        with_lines = os.getenv('HRAFN_WATCH_LINE') == '1'
        anchors = {}
        if with_lines:
            cutoff = sample['source_time_ms'] // 900000 * 900000
            annotations = [{'kind': 'horizontal_line', 'start_ms': cutoff - 900000, 'price': str(x)} for x in (price + 1, price - 1)]
            discussion = dict(venue='hyperliquid', network='MAINNET', instrument_type='perpetual', instrument='BTC',
                              interval='15m', as_of_ms=cutoff, annotations=annotations)
            submission = call('messages?scope=session:' + sid, dict(discussion=discussion,
                text='这是我提交的两条 BTC 观察线。只确认收到，不重复注册，不交易。命中时请标出实际穿越的那条原线，买一只写在文字里。'))
            anchors = {int(a['price']): dict(event_ref=submission['event_ref'], annotation_index=i) for i, a in enumerate(annotations)}
            record(discussion=discussion, event_ref=submission['event_ref'])
        levels = {register(price + 1, 'up', anchors.get(price + 1)): price + 1,
                  register(price - 1, 'down', anchors.get(price - 1)): price - 1}
        record(initial=sample, levels=list(levels.values()))
        event, payload = wait_for(get_event, 900)
        check = json.loads(payload)['checks'][0]
        prior, current = check['previous'], check['sample']
        level = levels[check['watch_ref']]
        assert check['observation_mode'] == 'live_bbo'
        assert (float(prior['price']) < level <= float(current['price'])) if level > price else (float(prior['price']) > level >= float(current['price']))
        record(hit=check, event=event)

        def sent():
            row = db.execute("SELECT status FROM outbox_messages WHERE dedupe_key=?", ('watch-reply:' + event,)).fetchone()
            if row and row[0] == 'sent':
                return next((item for item in call(path)['follow_up'] if item.get('input_ref') == event), None)

        reply = wait_for(sent, 250)
        calls = db.execute('SELECT tool_name,status FROM tool_calls WHERE input_id=? ORDER BY rowid', (event,)).fetchall()
        attempted = db.execute('SELECT count(*) FROM order_attempts').fetchone()[0]
        external = db.execute("SELECT count(*) FROM outbox_messages WHERE target_snapshot_json->>'$.channel' IS NOT 'http'").fetchone()[0]
        count = db.execute('SELECT count(*) FROM model_calls WHERE model LIKE ? AND status=?', ('%gpt-6.3-astra', 'succeeded')).fetchone()[0]
        record(reply=reply, calls=calls, successful_astra_calls=count, order_attempts=attempted, external=external)
        assert count > 0 and attempted == external == 0 and reply['delivery'] == 'sent'
        assert ('draw_chart', 'succeeded') in calls
        marks = reply['chart_drawings']
        assert marks and marks[0]['instrument'] == 'BTC' and marks[0]['interval'] == '15m'
        if with_lines:
            assert check['trigger']['line'] == anchors[level]
            assert marks[0]['annotation'] == annotations[anchors[level]['annotation_index']]
            # The anchor belongs to the submission. The observation's evidence ends at the crossing.
            assert cutoff <= prior['source_time_ms'] <= current['source_time_ms']
            assert marks[0]['as_of_ms'] == current['source_time_ms'] and len(marks) == 1
        else:
            assert marks[0]['annotation']['price'] == str(int(float(current['price'])))
        record(verified=True, chart_tool=True, submitted_threshold=with_lines)
    finally:
        for p in processes:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGTERM)
        for p in processes:
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait()
        db.close()


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir='/dev/shm', prefix='hrafn-bid-') as private:
        main(Path(private))
