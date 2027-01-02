"""Set STUDY_PYTHON_LIVE=1 to exercise the actual omarchy sandbox over SSH."""
import errno
import json
import os
import tempfile
import unittest
from pathlib import Path

import study_evidence as ev
import study_python as runtime
from test_study_evidence import SESSION, fixture


class EvidenceTest(unittest.TestCase):
    def test_verified_series_and_tampering(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            bundle = dict(session_ref=SESSION, **fixture(interval='4h'))
            checksum = bundle['sha256'] = ev.digest(bundle)
            (path / 'evidence.json').write_text(json.dumps(bundle))
            for name, content in ev.derived_files(bundle):
                (path / name).write_bytes(content.encode())
            source, payload = runtime.read_series(path, checksum)
            self.assertEqual(source['evidence_sha256'], checksum)
            self.assertNotIn(SESSION, payload)
            bars = json.loads(payload)['series'][0]['bars']
            self.assertEqual(len(bars), 126)
            self.assertTrue(all(x['close_time_ms'] == y['open_time_ms'] for x, y in zip(bars, bars[1:])))
            with self.assertRaises(ev.Invalid):
                runtime.read_series(path, '0' * 64)
            (path / 'matches.csv').write_bytes(b'changed')
            with self.assertRaises(ev.Invalid):
                runtime.read_series(path, checksum)


@unittest.skipUnless(os.getenv('STUDY_PYTHON_LIVE') == '1', 'requires SSH to omarchy')
class IsolationTest(unittest.TestCase):
    def test_boundaries(self):
        script = b'''
import json, os, socket

def denied(operation):
    try:
        operation()
    except OSError as exc:
        return exc.errno
    return 0

print(json.dumps(dict(
    environment=sorted(set(os.environ) - {'PWD', 'LC_CTYPE'}),
    hidden=[denied(lambda: os.stat(path)) for path in ['/home', '/etc', '/proc', '/run', '/Users']],
    root=denied(lambda: open('/probe', 'w')),
    script=denied(lambda: open('/analysis.py', 'w')),
    inet=denied(socket.socket), unix=denied(lambda: socket.socket(socket.AF_UNIX)),
    fork=denied(os.fork))))
'''
        result = runtime.run_isolated(script, '{}', 5)['result']
        self.assertEqual(result, dict(environment=[], hidden=[errno.ENOENT] * 5,
                                      root=errno.EROFS, script=errno.EROFS,
                                      inet=errno.EPERM, unix=errno.EPERM, fork=errno.EPERM))

    def test_timeout(self):
        with self.assertRaisesRegex(ev.Invalid, 'sandbox timeout'):
            runtime.run_isolated(b'while True: pass', '{}', 1)

    def test_invalid_output(self):
        with self.assertRaises(ValueError):
            runtime.run_isolated(b'print("not JSON")', '{}', 5)

    def test_drawdown_and_recovery(self):
        script = Path(__file__).with_name('study_python_drawdown.py').read_bytes()
        bars = [dict(close=str(p), close_time_ms=i * 1000) for i, p in enumerate([10, 10, 8, 9, 10, 6])]
        payload = json.dumps(dict(series=[dict(instrument='BTC', bars=bars)]))
        result = runtime.run_isolated(script, payload, 5)['result']['BTC']
        self.assertEqual(result['maximum']['max_drawdown_pct'], '40.00000000')
        self.assertIsNone(result['maximum']['recovered_ms'])
        completed = result['deepest_recovered']
        self.assertEqual(completed['max_drawdown_pct'], '20.00000000')
        self.assertEqual(completed['trough_to_recovery_ms'], 2000)
        self.assertEqual(completed['peak_to_recovery_ms'], 3000)


if __name__ == '__main__':
    unittest.main()
