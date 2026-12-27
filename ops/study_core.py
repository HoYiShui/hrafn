"""Private stdin protocol for Core. Only the existing Linux worker executes generated code."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import study_agent as agent
import study_evidence as ev
import study_python as runtime


def run_request(request):
    action = request['action']
    if action == 'parse':
        return dict(code=agent.get_script(request['reply'], ev.reference(request['event_ref'])).decode())
    session = ev.reference(request['session_ref'])
    task = ev.reference(request['task_ref'])
    revision = ev.integer(request['revision'], 'revision', 1)
    response = request['response']
    ev.verify_response(response, task, revision)
    bundle = dict(session_ref=session, **response)
    checksum = ev.digest(bundle)
    if action == 'prepare':
        return dict(evidence_sha256=checksum, **agent.build_question(request['question'], task, revision))
    ev.require(action == 'execute' and checksum == request['evidence_sha256'], 'source changed')
    backend = request['backend']
    ev.require(backend in ('local-linux', 'omarchy'), 'unknown backend')
    source, payload = runtime.build_series(bundle, checksum)
    report = runtime.run_verified_series(source, payload, request['code'].encode(), 10,
                                         local_linux=backend == 'local-linux')
    ev.require(isinstance(report['result'], dict), 'expected one JSON object')
    checksum = report.pop('sha256')
    # Send the original canonical bytes so Core can check the digest before decoding numbers.
    return dict(sha256=checksum, body=json.dumps(report, ensure_ascii=False, sort_keys=True,
                                                 separators=(',', ':'), allow_nan=False))


if __name__ == '__main__':
    try:
        print(json.dumps(run_request(ev.parse_json(sys.stdin.buffer.read())), allow_nan=False))
    except Exception:
        # Never forward stderr, SSH details or untrusted output to Core logs or the client.
        sys.exit(1)
