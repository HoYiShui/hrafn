"""Export the saved candles and optional completed analysis for one study revision."""
import argparse
import csv
import hashlib
import http.client
import io
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlencode

import study_evidence as ev
from study_python import build_series

CANDLE_COLUMNS = ('open_time_ms', 'close_time_ms', 'open', 'high', 'low', 'close', 'volume')


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode('utf-8')


def fetch_export(session, task, revision, run, personal):
    port = ev.integer(int(os.environ['API_PORT']), 'API_PORT', 1, 65535)
    token = os.environ['API_AUTH_TOKEN']
    ev.require(token and '\r' not in token and '\n' not in token, 'API_AUTH_TOKEN')
    query = {'revision': revision}
    if run:
        query['run_ref'] = run
    if personal:
        query.update(personal_ref=personal[0], source_ref=personal[1])
    path = f'/v1/sessions/{session}/studies/{task}/export?{urlencode(query)}'
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        conn.request('GET', path, headers={'Authorization': 'Bearer ' + token})
        response = conn.getresponse()
        ev.require(response.status == 200, f'HTTP {response.status} ' + {
            401: 'API 鉴权失败', 404: '指定来源或运行不可读', 409: '该版本或运行的证据不完整',
        }.get(response.status, '读取研究文件失败'))
        return ev.parse_json(response.read())
    finally:
        conn.close()


def build_files(evidence, session, task, revision, analysis):
    ev.verify_response(evidence, task, revision)
    bundle = dict(session_ref=session, **evidence)
    digest = ev.digest(bundle)
    bundle['sha256'] = digest
    study, selection = evidence['study'], evidence['selection']
    csv_data = io.StringIO(newline='')
    writer = csv.writer(csv_data, lineterminator='\n')
    writer.writerow(('instrument', 'interval', *CANDLE_COLUMNS))
    coverage = []
    for result in evidence['artifact']['results']:
        spec, pages = (result['data'][key] for key in ('spec', 'pages'))
        instrument = spec['instrument']
        bars = [bar for page in reversed(pages) for bar in page['candles']]
        for bar in bars:
            writer.writerow((instrument, spec['interval'], *(bar[key] for key in CANDLE_COLUMNS)))
        coverage.append(dict(instrument=instrument, rows=len(bars), open_time_ms=bars[0]['open_time_ms'],
                             close_time_ms=bars[-1]['close_time_ms'], pages=len(pages)))
    files = {'evidence.json': json_bytes(bundle), 'candles.csv': csv_data.getvalue().encode('utf-8')}
    analysis_source = None
    if analysis is not None:
        run, question, code, result_json = (analysis[k] for k in ('run_ref', 'question', 'code', 'result_json'))
        ev.reference(run)
        ev.require(type(question) is str and question.strip() and type(code) is str and code.strip(), '分析问题或代码无效')
        ev.compare(analysis, dict(run_ref=run, revision=revision, question=question, code=code, result_json=result_json), 'analysis')
        report = ev.parse_json(result_json)
        source, payload = build_series(bundle, digest)
        script, payload = code.encode('utf-8'), payload.encode('utf-8')
        ev.compare(report['source'], source, 'analysis.result.source')
        ev.require(report['script_sha256'] == sha256(script), '脚本 SHA-256 与运行不符')
        ev.require(report['input_sha256'] == sha256(payload), '行情输入 SHA-256 与运行不符')
        ev.require(isinstance(report['result'], dict) and report['timeout_seconds'] == 10
                   and report['backend'] in ('local/bwrap+seccomp', 'omarchy/bwrap+seccomp')
                   and type(report['python']) is str and report['python'], '分析报告无效')
        for key in ('worker_sha256', 'sha256'):
            ev.require(re.fullmatch('[0-9a-f]{64}', report[key]), f'analysis.result.{key}')
        files.update({'analysis.py': script, 'analysis-input.json': payload,
                      'analysis-result.json': result_json.encode('utf-8')})
        analysis_source = dict(run_ref=run, question=question, python=report['python'], backend=report['backend'],
                               timeout_seconds=report['timeout_seconds'], worker_sha256=report['worker_sha256'],
                               execution_report_sha256=report['sha256'])
    source = dict(schema_version=1, session_ref=session, task_ref=task, revision=revision, market=ev.MARKET,
                  interval=study['interval'], selection=selection, lookback_days=study['lookback_days'],
                  include_volume=study['include_volume'], coverage=coverage, evidence_sha256=digest,
                  candles='Saved closed candles in instrument order and ascending UTC time. Prices and volumes are source decimals.',
                  analysis=analysis_source, files={name: sha256(content) for name, content in files.items()})
    files['source.json'] = json_bytes(source)
    return files


def export_files(session, task, revision, run, personal, output):
    response = fetch_export(session, task, revision, run, personal)
    analysis = response['analysis']
    ev.compare(response, dict(schema_version=1, session_ref=session, evidence=response['evidence'], analysis=analysis), 'export')
    if run:
        ev.require(isinstance(analysis, dict) and analysis.get('run_ref') == run, '运行编号与请求不符')
    else:
        ev.require(analysis is None, '响应包含未请求的分析运行')
    files = build_files(response['evidence'], session, task, revision, analysis)
    output.mkdir(mode=0o700)
    created = []
    try:
        # The manifest goes last, so an interrupted export cannot pass verification.
        for name, content in files.items():
            path = output / name
            with open(path, 'xb', opener=lambda filename, flags: os.open(filename, flags, 0o600)) as file:
                created.append(path)
                file.write(content)
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        output.rmdir()
        raise
    return sha256(files['source.json'])


def verify_files(directory, expected):
    raw_source = ev.read_member(directory, 'source.json')
    manifest = ev.parse_json(raw_source)
    session, task = (ev.reference(manifest[key]) for key in ('session_ref', 'task_ref'))
    revision = ev.integer(manifest['revision'], 'revision', 1)
    raw_evidence = ev.read_member(directory, 'evidence.json')
    evidence = ev.parse_json(raw_evidence)
    ev.require(evidence.pop('session_ref') == session, 'evidence.session_ref')
    ev.require(evidence.pop('sha256') == ev.digest(dict(session_ref=session, **evidence)), 'evidence.sha256')
    analysis = manifest['analysis']
    if analysis is not None:
        analysis = dict(run_ref=analysis['run_ref'], revision=revision, question=analysis['question'],
                        code=ev.read_member(directory, 'analysis.py').decode('utf-8'),
                        result_json=ev.read_member(directory, 'analysis-result.json').decode('utf-8'))
    actual = sha256(raw_source)
    ev.require(expected is None or expected == actual, '来源清单 SHA-256 不一致')
    for name, content in build_files(evidence, session, task, revision, analysis).items():
        ev.require(ev.read_member(directory, name) == content, f'{name} 内容不一致')
    return actual


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export', help='通过本机 Core 导出指定版本到新目录')
    export.add_argument('--session', required=True, type=ev.reference)
    export.add_argument('--task', required=True, type=ev.reference)
    export.add_argument('--revision', required=True, type=int)
    export.add_argument('--run', type=ev.reference, help='已完成的分析运行 UUID')
    export.add_argument('--personal-ref', type=ev.reference)
    export.add_argument('--source-ref', type=lambda value: value if value == 'today' else ev.reference(value))
    export.add_argument('--out', required=True, type=Path)
    verify = commands.add_parser('verify', help='离线逐项核对导出文件并复算原研究统计')
    verify.add_argument('directory', type=Path)
    verify.add_argument('--sha256', help='独立保存的来源清单摘要')
    args = parser.parse_args()
    try:
        if args.command == 'export':
            ev.require(bool(args.personal_ref) == bool(args.source_ref), 'Personal 引用需要同时提供两个编号')
            personal = (args.personal_ref, args.source_ref) if args.personal_ref else None
            checksum = export_files(args.session, args.task, ev.integer(args.revision, 'revision', 1),
                                    args.run, personal, args.out)
            print(args.out.resolve())
        else:
            checksum = verify_files(args.directory, args.sha256)
    except ev.Invalid as exc:
        print(f'失败，{exc}', file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError,
            http.client.HTTPException) as exc:
        print(f'失败，{type(exc).__name__}。请检查配置、文件和输出路径。', file=sys.stderr)
        return 1
    print(f'复核通过，source.json SHA-256 {checksum}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
