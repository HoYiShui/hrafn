import copy
import csv
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import study_evidence as ev

SESSION, TASK = str(uuid4()), str(uuid4())
DAY = 86400000
BASE = 1704067200000  # 2024-01-01 UTC


def fixture(volume=False, instruments=('BTC',), interval='1d'):
    step = ev.STEPS[interval]
    cutoff = BASE + 21 * DAY
    window = dict(interval=interval, start_ms=cutoff-2*step, end_ms=cutoff-step)
    selection = dict(**window, instrument='BTC', kind='rectangle', annotation_index=0,
                     start_price='90', end_price='110', as_of_ms=cutoff+123)
    results = []
    for name in instruments:
        spec = dict(**window, instrument=name, include_volume=volume, lookback_days=21, as_of_ms=cutoff+123)
        bars = []
        for i in range(21 * DAY // step):
            price = {12: '200', 18: '50'}.get(i, '100')
            bars.append(dict(open_time_ms=BASE+i*step, close_time_ms=BASE+(i+1)*step,
                             open='100', high='210', low='40', close=price,
                             volume='1.00' if i in (3, 19) else '0'))
        pages = []
        for stop in range(len(bars), 0, -100):
            candles = bars[max(0, stop-100):stop]
            pages.append(dict(instrument=name, interval=interval, venue='hyperliquid', network='MAINNET',
                              instrument_type='perpetual', kind='candles', basis='perpetual_trade_ohlcv',
                              observed_at_ms=cutoff+200, as_of_ms=BASE+stop*step, source_time_ms=BASE+stop*step,
                              requested_count=len(candles), candles=candles, missing_count=0,
                              status='current', forming_excluded=False))
        with ev.localcontext() as ctx:
            ctx.prec = 40
            ctx.rounding = ev.ROUND_HALF_UP
            report = ev.calculate_report(spec, bars)
            results.append(dict(data=dict(spec=spec, pages=pages), report=report, summary=ev.build_summary(report)))
    total = (len(pages)+1)*len(instruments)
    study = dict(**window, task_ref=TASK, revision=2, status='completed', instruments=list(instruments),
                 lookback_days=21, include_volume=volume, created_at_ms=cutoff+150, updated_at_ms=cutoff+300,
                 total_pages=total, completed_pages=total, summary='\n\n'.join(r['summary'] for r in results))
    artifact = dict(schema_version=1, task_ref=TASK, revision=2, selection=selection.copy(), results=results)
    return dict(schema_version=1, study=study, selection=selection, artifact=artifact)


class StudyEvidenceTest(unittest.TestCase):
    def test_hand_calculated_price_ranking_and_outcomes(self):
        # Eligible ends 2..11 tie. End 11 touches the selection after seven days.
        response = fixture()
        ev.verify_response(response, TASK, 2)
        r = response['artifact']['results'][0]['report']
        self.assertEqual(r['reference_returns_pct'], ['100.00000000', '0.00000000'])
        self.assertEqual(r['reference_volume_changes'], [])
        self.assertEqual(r['candidates'], 10)
        self.assertEqual([(m['end_ms'], m['distance'], m['return_24h_pct'], m['return_7d_pct']) for m in r['matches']],
                         [(BASE+3*DAY, '70.71067812', '0.000000', '0.000000'),
                          (BASE+12*DAY, '70.71067812', '100.000000', '-50.000000')])
        self.assertEqual(r['after_24h'], dict(count=2, positive=1, flat=1, mean_pct='50.000000',
                         min_pct='0.000000', p25_pct='25.000000', median_pct='50.000000',
                         p75_pct='75.000000', max_pct='100.000000'))
        self.assertEqual(r['after_7d']['p25_pct'], '-37.500000')
        self.assertEqual(r['after_7d']['p75_pct'], '-12.500000')
        self.assertEqual(r['joint']['counts'], [[0, 0, 0], [0, 1, 0], [1, 0, 0]])
        base = r['baseline']
        self.assertEqual(base['joint']['counts'], [[0, 0, 0], [0, 8, 1], [1, 0, 0]])
        self.assertEqual(base['after_24h']['mean_pct'], '10.000000')
        self.assertEqual(base['after_7d']['mean_pct'], '5.000000')
        self.assertIn('最相似窗口收于 2024-01-04 00:00 UTC', response['study']['summary'])

    def test_volume_reranks_and_nonzero_weight(self):
        response = fixture(True)
        ev.verify_response(response, TASK, 2)
        result = response['artifact']['results'][0]
        r = result['report']
        self.assertEqual(r['reference_volume'], '1')
        self.assertEqual(r['reference_volume_changes'], ['1.00000000', '-1.00000000'])
        self.assertEqual([m['end_ms'] for m in r['matches']], [BASE+5*DAY])
        bars = result['data']['pages'][0]['candles']
        bars[3]['volume'] = '0'
        bars[18]['volume'] = '3'
        r = ev.calculate_report(result['data']['spec'], bars)
        self.assertEqual(r['reference_volume_changes'], ['-0.50000000', '-1.00000000'])
        self.assertEqual(r['matches'][0]['distance'], '70.71509740')

    def test_rank_limit_and_time_boundaries(self):
        response = fixture()
        data = response['artifact']['results'][0]['data']
        bars = [dict(data['pages'][0]['candles'][0], open_time_ms=BASE+i*DAY,
                     close_time_ms=BASE+(i+1)*DAY) for i in range(365)]
        spec = dict(data['spec'], lookback_days=365, start_ms=BASE+363*DAY,
                    end_ms=BASE+364*DAY, as_of_ms=BASE+365*DAY)
        report = ev.calculate_report(spec, bars)
        self.assertEqual([m['end_ms'] for m in report['matches']], [BASE+(3+9*i)*DAY for i in range(20)])
        self.assertEqual(report['baseline']['after_24h']['flat'], 354)
        for field, value in [('as_of_ms', BASE+21*DAY-1), ('as_of_ms', 2**53-1), ('start_ms', BASE+19*DAY+1)]:
            changed = copy.deepcopy(response)
            changed['selection'][field] = changed['artifact']['selection'][field] = value
            with self.assertRaisesRegex(ev.Invalid, 'as_of_ms|UTC'):
                ev.verify_response(changed, TASK, 2)
        response['artifact']['results'][0]['report']['matches'].reverse()
        with self.assertRaisesRegex(ev.Invalid, 'matches'):
            ev.verify_response(response, TASK, 2)

    def test_semantic_tampering_even_with_new_checksum(self):
        original = fixture(True, ('BTC', 'SOL'), '4h')
        ev.verify_response(original, TASK, 2)
        for change in [
            lambda x: x['study'].update(revision=3),
            lambda x: x['selection'].update(start_price='99'),
            lambda x: x['artifact']['results'].reverse(),
            lambda x: x['study'].update(summary='untrusted'),
            lambda x: x.update(account='private'),
            lambda x: x.update(schema_version=True),
        ]:
            value = copy.deepcopy(original)
            change(value)
            with self.assertRaises(ev.Invalid):
                ev.verify_response(value, TASK, 2)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'case.json'
            for key, value in [('high', '10'), ('volume', '-1'), ('open_time_ms', BASE+1), ('close', '110'),
                               ('source_time_ms', BASE), ('observed_at_ms', BASE), ('forming_excluded', True),
                               ('distance', '0'), ('return_7d_pct', '3'), ('close_24h', '9'), ('end_ms', BASE),
                               ('reference_volume_changes', []), ('p75_pct', '1'), ('counts', []),
                               ('requested_matches', 1), ('mean_pct', '99'), ('summary', 'private')]:
                with self.subTest(key=key):
                    bundle = dict(session_ref=SESSION, **copy.deepcopy(original))
                    result = bundle['artifact']['results'][1]
                    page = result['data']['pages'][0]
                    r = result['report']
                    for target in [page['candles'][-1], page, r['matches'][-1], r, r['baseline']['after_7d'],
                                   r['joint'], result]:
                        if key in target:
                            target[key] = value
                            break
                    else:
                        self.fail(key)
                    bundle['sha256'] = ev.digest(bundle)
                    path.write_text(json.dumps(bundle))
                    with self.assertRaises(ev.Invalid):
                        ev.verify_file(path, None)

    @patch('study_evidence.http.client.HTTPConnection')
    def test_export_and_offline(self, connection):
        token = uuid4().hex
        reply = connection.return_value.getresponse.return_value
        reply.status = 200
        reply.read.return_value = json.dumps(fixture(False, ('BTC', 'ETH'), '1h')).encode()
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            out = Path(tmp) / 'new'
            with patch.dict(os.environ, API_PORT='12345', API_AUTH_TOKEN=token):
                checksum = ev.export_study(SESSION, TASK, 2, out)
            connection.assert_called_once_with('127.0.0.1', 12345, timeout=30)
            connection.return_value.request.assert_called_once_with('GET',
                f'/v1/sessions/{SESSION}/studies/{TASK}?revision=2', headers={'Authorization': 'Bearer ' + token})
            path = out / 'evidence.json'
            self.assertEqual(ev.verify_file(path, checksum), checksum)
            self.assertEqual(out.stat().st_mode & 0o777, 0o700)
            for file in out.iterdir():
                self.assertNotIn(token, file.read_text())
                self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            with (out / 'matches.csv').open() as f:
                rows = list(csv.DictReader(f))
            self.assertEqual([row['instrument'] for row in rows], ['BTC', 'BTC', 'ETH', 'ETH'])
            self.assertIn('联合计数', (out / 'summary.md').read_text())
            with self.assertRaises(ev.Invalid):
                ev.export_study(SESSION, TASK, 2, out)
            self.assertEqual(ev.verify_file(path, checksum), checksum)
            connection.assert_called_once()
            bundle = json.loads(path.read_text())
            bundle['artifact']['results'][0]['data']['pages'][0]['candles'][0]['high'] = '211'
            path.write_text(json.dumps(bundle))
            with self.assertRaisesRegex(ev.Invalid, 'SHA-256'):
                ev.verify_file(path, None)
            del bundle['sha256']
            bundle['sha256'] = ev.digest(bundle)
            path.write_text(json.dumps(bundle))
            with self.assertRaisesRegex(ev.Invalid, 'SHA-256'):
                ev.verify_file(path, checksum)

    def test_directory_verifies_exact_derivatives(self):
        with tempfile.TemporaryDirectory() as tmp, patch('study_evidence.fetch_response', return_value=fixture()):
            out = Path(tmp) / 'export'
            checksum = ev.export_study(SESSION, TASK, 2, out)
            self.assertEqual(ev.verify_file(out, None), checksum)
            self.assertEqual(ev.verify_file(out, checksum), checksum)
            with self.assertRaisesRegex(ev.Invalid, 'SHA-256'):
                ev.verify_file(out, '0' * 64)
            for name in ('summary.md', 'matches.csv'):
                with self.subTest(name=name):
                    path = out / name
                    original = path.read_bytes()
                    path.write_bytes(original.replace(b'BTC', b'ETH'))
                    with self.assertRaisesRegex(ev.Invalid, name):
                        ev.verify_file(out, checksum)
                    self.assertEqual(ev.verify_file(out / 'evidence.json', checksum), checksum)
                    path.write_bytes(original.replace(b'\r\n', b'\n') if name == 'matches.csv'
                                     else original.replace(b'\n', b'\r\n'))
                    with self.assertRaisesRegex(ev.Invalid, name):
                        ev.verify_file(out, None)
                    path.unlink()
                    with self.assertRaisesRegex(ev.Invalid, name):
                        ev.verify_file(out, None)
                    target = Path(tmp) / name
                    target.write_bytes(original)
                    path.symlink_to(target)
                    with self.assertRaisesRegex(ev.Invalid, name):
                        ev.verify_file(out, None)
                    path.unlink()
                    target.rename(path)

    def test_directory_recomputes_json_before_derivatives(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            with self.assertRaisesRegex(ev.Invalid, 'evidence.json'):
                ev.verify_file(out, None)
            bundle = dict(session_ref=SESSION, **fixture())
            bundle['artifact']['results'][0]['report']['matches'].reverse()
            bundle['sha256'] = ev.digest(bundle)
            (out / 'evidence.json').write_text(json.dumps(bundle))
            with self.assertRaisesRegex(ev.Invalid, 'matches\\['):
                ev.verify_file(out, bundle['sha256'])

    def test_legacy_summary_and_optional_highlights(self):
        response = fixture()
        result = response['artifact']['results'][0]
        legacy = (
            'Hyperliquid 主网永续 BTC 1d，UTC 首尾开盘 2024-01-20 00:00 至 2024-01-21 00:00，2 根，末收 2024-01-22 00:00。'
            '截至 2024-01-22T00:00:00.123Z，从末收回看 21 天（2024-01-01 00:00 起）。逐根前收收益率（百分点）按均方根差排序，未用成交量。'
            '从 10 个窗口依次取最近 2 个，形态及后7天收益区间互不重叠，均在选区开始前或当时结束。'
            '相对形态末收，24小时涨1/2，平1，均值50.000000%，中位50.000000%，四分位区间[25.000000,75.000000]%，'
            '7天涨0/2，平1，均值-25.000000%，中位-25.000000%，四分位区间[-37.500000,-12.500000]%。'
            '方向计数（行24小时、列7天，均跌平涨）[[0,0,0],[0,1,0],[1,0,0]]。'
            '最近邻末收 2024-01-04 00:00，距离70.71067812，24小时0.000000%，7天0.000000%。'
            '全体窗口基准（含近邻，可重叠）24小时涨1/10，平9，均值10.000000%，中位0.000000%，四分位区间[0.000000,0.000000]%，'
            '7天涨1/10，平8，均值5.000000%，中位0.000000%，四分位区间[0.000000,0.000000]%。'
            '历史样本有限且可能相关，未扣费用和资金费，终点收益不代表期间路径或未来概率。')
        study = response['study']
        result['summary'] = study['summary'] = legacy
        ev.verify_response(response, TASK, 2)
        highlight = dict(instrument='BTC', samples=2, median_24h_pct='50.000000', median_7d_pct='-25.000000')
        study['highlights'] = [highlight]
        ev.verify_response(response, TASK, 2)
        self.assertIn('## BTC 1d · 2 个相似样本', ev.render_markdown(dict(session_ref=SESSION, sha256=ev.digest(response), **response)))
        for key, value in [('instrument', 'SOL'), ('samples', 1), ('median_24h_pct', '0'), ('median_7d_pct', 0)]:
            study['highlights'] = [{**highlight, key: value}]
            with self.assertRaisesRegex(ev.Invalid, 'highlights'):
                ev.verify_response(response, TASK, 2)
        study['highlights'] = [highlight]
        result['summary'] = study['summary'] = legacy.replace('最近 2 个', '最近 3 个')
        with self.assertRaisesRegex(ev.Invalid, 'summary'):
            ev.verify_response(response, TASK, 2)

    def test_reject_duplicate_keys_and_wrong_revision(self):
        with self.assertRaises(ev.Invalid):
            ev.parse_json('{"revision":1,"revision":2}')
        with self.assertRaises(ev.Invalid):
            ev.verify_response(fixture(), TASK, 1)


if __name__ == '__main__':
    unittest.main()
