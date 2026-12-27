"""Request Python in an HTTP TradingSession and run it on a verified study in Bubblewrap."""
import argparse
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import study_evidence as ev
import study_python as runtime


def request_session(path, body=None, request_id=None):
    port = ev.integer(int(os.environ['API_PORT']), 'API_PORT', 1, 65535)
    headers = {'Authorization': 'Bearer ' + os.environ['API_AUTH_TOKEN']}
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=15)
    try:
        if body is None:
            conn.request('GET', path, headers=headers)
        else:
            headers.update({'Content-Type': 'application/json', 'Idempotency-Key': request_id})
            conn.request('POST', path, json.dumps(body).encode(), headers)
        response = conn.getresponse()
        ev.require(response.status in (200, 201), f'HTTP {response.status}')
        return ev.parse_json(response.read())
    finally:
        conn.close()


def build_question(question, task, revision):
    ev.require(question.strip() and '\x00' not in question, 'empty or invalid question')
    text = f'''为历史研究 {task} 第 {revision} 版编写独立分析脚本。问题如下。
{question}
只返回一个精简的 ```python 代码块，完整回复须在 4096 字符以内，省略解释和冗长注释。不要调用其他工具或声称已运行。脚本只从 json.load(sys.stdin)["series"] 读取按币分组的列表。每组有 instrument、interval 和从早到晚的 bars。每根有 open_time_ms、close_time_ms（UTC 毫秒整数），open、high、low、close、volume（十进制字符串）。这是完整回看窗口的已收盘行情。对事件后的收益，从事件末根收盘起算。若末根下标为 i，「之后第 N 根」或「后第 N 根」对应 i+N。例如「连续两根阳线后第五根收盘较第二根收盘」须另取五根，比较第七根和第二根。只有明确指定「从首根开始计数」才从形态首根数。须验证时间差与周期一致并剔除后续不完整的窗口。遵守问题明确指定的其他基准。将实际起算点、后续根数和时长写进结果，便于用户核对。使用 Python 3 标准库、Decimal 和十进制字符串输出，禁止网络、文件与子进程。只打印一个 JSON 对象，标明样本数和单位，缺失值用 null。'''
    ev.require(len(text.encode('utf-16-le')) <= 8192, 'question exceeds Session input limit')
    return {'text': text, 'discussion_only': True}


def get_script(reply, event):
    ev.require(reply.get('event_ref') == event and reply.get('state') == 'reply', 'no matching final reply')
    match = re.fullmatch(r'```python[ \t]*\r?\n(.+?)\r?\n```', reply['text'].strip(), re.S)
    ev.require(match and '```' not in match[1] and match[1].strip(), 'expected one Python block')
    return (match[1] + '\n').encode()


def run_question(session, task, revision, question, output, timeout, local_linux):
    session, task = ev.reference(session), ev.reference(task)
    question_body = build_question(question, task, revision)
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='research-', dir=output))
    print(folder, flush=True)
    evidence = folder / 'study'
    checksum = ev.export_study(session, task, revision, evidence)
    request_id = str(uuid.uuid4())
    scope = '?scope=session:' + session
    trail = dict(session_ref=session, task_ref=task, revision=revision, evidence_sha256=checksum,
                 request_id=request_id, question=question)
    (folder / 'request.json').write_text(json.dumps(trail, ensure_ascii=False, indent=2), encoding='utf-8')
    receipt = request_session('/v1/messages' + scope, question_body, request_id)
    event = ev.reference(receipt['event_ref'])
    (folder / 'receipt.json').write_text(json.dumps({'event_ref': event}))
    deadline = time.monotonic() + 300
    while True:
        # The legacy endpoint returns 404 between receipt and run admission.
        result = request_session('/v1/results/' + request_id + scope + '&progress=1')
        ev.require(result.get('event_ref') == event, 'receipt changed')
        if result.get('state') != 'pending':
            break
        ev.require(time.monotonic() < deadline, 'reply timeout, check the saved request before retrying')
        time.sleep(0.75)
    script = get_script(result, event)
    # Recheck visibility after generation. A saved local file cannot grant renewed access.
    current = ev.fetch_response(session, task, revision)
    ev.require(ev.digest(dict(session_ref=session, **current)) == checksum, 'source changed')
    source = folder / 'generated.py'
    source.write_bytes(script)
    run = runtime.run_study(evidence, source, folder, timeout, checksum, local_linux=local_linux)
    print(run / 'result.json')
    return run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--session', required=True)
    parser.add_argument('--task', required=True)
    parser.add_argument('--revision', type=int, required=True)
    parser.add_argument('--question', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--timeout', type=int, default=10, help='sandbox wall time in seconds')
    parser.add_argument('--local-linux', action='store_true', help='use local bwrap instead of SSH to omarchy')
    args = parser.parse_args()
    try:
        ev.require(args.timeout > 0, 'invalid timeout')
        ev.require(not args.local_linux or sys.platform == 'linux', 'local execution requires Linux isolation')
        run_question(args.session, args.task, args.revision, args.question, args.out, args.timeout, args.local_linux)
    except ev.Invalid as exc:
        print(exc, file=sys.stderr)
        return 1
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError,
            OSError, http.client.HTTPException, subprocess.TimeoutExpired) as exc:
        print(f'Research failed ({type(exc).__name__})', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
