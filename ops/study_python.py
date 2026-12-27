"""Run offline research on omarchy. Scripts read JSON series from stdin and print one JSON value."""
import argparse
import hashlib
import json
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

import study_evidence as ev

WORKER = Path(__file__).with_name('study_python_worker.py')


def read_series(directory, expected):
    checksum = ev.verify_file(directory, expected)
    bundle = ev.parse_json(ev.read_member(directory, 'evidence.json'))
    # Bind the exact in-memory input to the verified snapshot even if files changed.
    ev.require(bundle.pop('sha256') == checksum == ev.digest(bundle), 'evidence changed')
    return build_series(bundle, checksum)


def build_series(bundle, checksum):
    study = bundle['study']
    source = dict(evidence_sha256=checksum, task_ref=study['task_ref'], revision=study['revision'],
                  interval=study['interval'], instruments=study['instruments'], **ev.MARKET)
    series = []
    for result in bundle['artifact']['results']:
        data = result['data']
        bars = [bar for page in reversed(data['pages']) for bar in page['candles']]
        series.append(dict(instrument=data['spec']['instrument'], interval=study['interval'], bars=bars))
    return source, json.dumps(dict(series=series), separators=(',', ':'))


def run_isolated(script, payload, timeout, *, local_linux=False):
    ev.require(timeout > 0, 'timeout must be positive')
    worker = WORKER.read_bytes()
    request = json.dumps(dict(script=script.decode('utf-8'), input=payload, timeout=timeout))
    # Only trusted launcher code enters the SSH command. No user data in shell arguments.
    command = ['ssh', '-T', '-oBatchMode=yes', '-oClearAllForwardings=yes', '-a', '-x', 'omarchy',
               '/usr/bin/python3 -ISB -c ' + shlex.quote(worker.decode())]
    if local_linux:
        ev.require(sys.platform == 'linux', 'local execution requires Linux isolation')
        command = ['/usr/bin/python3', '-ISB', '-c', worker.decode()]
    proc = subprocess.run(command, input=request.encode(), stdout=subprocess.PIPE, timeout=timeout + 30)
    ev.require(proc.returncode == 0, 'SSH or sandbox launcher failed')
    response = ev.parse_json(proc.stdout)
    if 'error' in response:
        raise ev.Invalid(response['error'])
    result = ev.parse_json(response['stdout'])
    json.dumps(result, allow_nan=False)
    return dict(python=response['python'], worker_sha256=hashlib.sha256(worker).hexdigest(),
                backend=('local' if local_linux else 'omarchy') + '/bwrap+seccomp', timeout_seconds=timeout, result=result)


def run_verified_series(source, payload, script, timeout, *, local_linux=False):
    report = run_isolated(script, payload, timeout, local_linux=local_linux)
    report.update(source=source, input_sha256=hashlib.sha256(payload.encode()).hexdigest(),
                  script_sha256=hashlib.sha256(script).hexdigest())
    report['sha256'] = ev.digest(report)
    return report


def run_study(directory, script_path, output, timeout, expected=None, *, local_linux=False):
    source, payload = read_series(directory, expected)
    script = script_path.read_bytes()
    report = run_verified_series(source, payload, script, timeout, local_linux=local_linux)
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix='run-', dir=output))
    (run / 'analysis.py').write_bytes(script)
    (run / 'result.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    return run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence', type=Path, help='verified export directory')
    parser.add_argument('--sha256', help='independently saved evidence digest')
    parser.add_argument('--script', type=Path, required=True, help='UTF-8 Python source')
    parser.add_argument('--out', type=Path, required=True, help='parent directory for fresh runs')
    parser.add_argument('--timeout', type=int, default=10, help='sandbox wall time in seconds')
    args = parser.parse_args()
    try:
        print(run_study(args.evidence, args.script, args.out, args.timeout, args.sha256))
    except ev.Invalid as exc:
        print(exc, file=sys.stderr)
        return 1
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError,
            OSError, subprocess.TimeoutExpired) as exc:
        print(f'Research failed ({type(exc).__name__})', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
