import copy
import csv
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import study_evidence as ev
import study_files as files
from study_python import build_series
from test_study_evidence import SESSION, TASK, fixture


class StudyFilesTest(unittest.TestCase):
    def setUp(self):
        evidence = fixture(True, ('BTC', 'ETH'), '4h')
        bundle = dict(session_ref=SESSION, **evidence)
        source, payload = build_series(bundle, ev.digest(bundle))
        code = 'print(\'{"samples":126}\')\n'
        report = dict(source=source, script_sha256=files.sha256(code.encode()),
                      input_sha256=files.sha256(payload.encode()), worker_sha256='a'*64,
                      python='3.14', backend='local/bwrap+seccomp', timeout_seconds=10, result={'samples': 126})
        report['sha256'] = ev.digest(report)
        self.run = str(uuid4())
        self.response = dict(schema_version=1, session_ref=SESSION, evidence=evidence,
                             analysis=dict(run_ref=self.run, revision=2, question='统计行数', code=code,
                                           result_json=files.json_bytes(report).decode()))
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.output = Path(directory.name) / 'review'

    def export(self, response, run):
        with patch('study_files.fetch_export', return_value=response):
            return files.export_files(SESSION, TASK, 2, run, None, self.output)

    def test_export_keeps_every_decimal_and_exact_analysis_input(self):
        checksum = self.export(self.response, self.run)
        self.assertEqual(files.verify_files(self.output, checksum), checksum)
        with (self.output / 'candles.csv').open(newline='') as stream:
            actual = list(csv.DictReader(stream))
        results = self.response['evidence']['artifact']['results']
        expected = [dict(instrument=result['data']['spec']['instrument'], interval='4h', **{k: str(v) for k, v in bar.items()})
                    for result in results for page in reversed(result['data']['pages']) for bar in page['candles']]
        self.assertEqual(actual, expected)
        manifest = ev.parse_json((self.output / 'source.json').read_bytes())
        self.assertEqual(manifest['analysis']['run_ref'], self.run)
        self.assertEqual(manifest['files']['analysis.py'], files.sha256(self.response['analysis']['code'].encode()))
        for name in ('source.json', 'candles.csv', 'analysis.py', 'analysis-input.json', 'analysis-result.json'):
            with self.subTest(name=name):
                path = self.output / name
                content = path.read_bytes()
                path.unlink()
                with self.assertRaises(ev.Invalid):
                    files.verify_files(self.output, checksum)
                path.write_bytes(content + b'\n')
                with self.assertRaises(ev.Invalid):
                    files.verify_files(self.output, checksum)
                path.write_bytes(content)
        self.assertEqual(files.verify_files(self.output, checksum), checksum)

    def test_incomplete_or_mismatched_source_leaves_no_export(self):
        for mutate in (
            lambda r: r.update(analysis=None),
            lambda r: r['analysis'].update(run_ref=str(uuid4())),
            lambda r: r['analysis'].update(code='print(1)'),
            lambda r: r['evidence']['artifact']['results'][0]['data']['pages'].pop(),
            lambda r: r['evidence']['artifact']['results'][0]['data']['pages'][0]['candles'][0].update(volume='1.0'),
        ):
            response = copy.deepcopy(self.response)
            mutate(response)
            with self.assertRaises(ev.Invalid):
                self.export(response, self.run)
            self.assertFalse(self.output.exists())
        with self.assertRaises(ev.Invalid):
            self.export(self.response, None)
        response = dict(self.response, analysis=None)
        checksum = self.export(response, None)
        self.assertEqual(files.verify_files(self.output, checksum), checksum)
        self.assertFalse((self.output / 'analysis.py').exists())
