"""Export completed desktop studies and independently verify v1 evidence."""
import argparse
import csv
import hashlib
import http.client
import io
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP, localcontext
from pathlib import Path
from uuid import UUID

DAY = 86_400_000
STEPS = {'15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': DAY}
INSTRUMENTS = {'BTC': 1, 'ETH': 2, 'SOL': 4}
MARKET = dict(venue='hyperliquid', network='MAINNET', basis='perpetual_trade_ohlcv')
SIGNS = ['down', 'flat', 'up']


class Invalid(ValueError):
    pass


def require(condition, path):
    if not condition:
        raise Invalid(path)


def compare(actual, expected, path):
    # Only expected keys enter diagnostics. Python otherwise equates True and 1.
    if actual is expected:
        return
    require(type(actual) is type(expected), path)
    if isinstance(expected, dict):
        require(actual.keys() == expected.keys(), path + ' 字段')
        for key, value in expected.items():
            compare(actual[key], value, f'{path}.{key}')
    elif isinstance(expected, list):
        require(len(actual) == len(expected), path + ' 数量')
        for i, value in enumerate(expected):
            compare(actual[i], value, f'{path}[{i}]')
    else:
        require(actual == expected, path)


def integer(value, path, low=0, high=2**53 - 1):
    require(type(value) is int and low <= value <= high, path)
    return value


def reference(value):
    require(isinstance(value, str) and str(UUID(value)) == value.lower(), 'UUID')
    return value


def utc(ms):
    seconds, millis = divmod(ms, 1000)
    return datetime.fromtimestamp(seconds, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S') + f'.{millis:03}Z'


def read_bars(data, spec, now):
    compare(data, dict(spec=spec, pages=data['pages']), 'data')
    step = STEPS[spec['interval']]
    cursor = spec['end_ms'] + step
    count = spec['lookback_days'] * (DAY // step)
    require(count <= 5000 and count * step <= cursor <= spec['as_of_ms'], '回看范围或未收盘选区')
    pages = data['pages']
    require(isinstance(pages, list) and len(pages) == (count + 99) // 100, 'pages 数量')
    bars = []
    for i, page in enumerate(pages):
        path = f'pages[{i}]'
        size = min(100, count - i * 100)
        observed = integer(page['observed_at_ms'], path + '.observed_at_ms', spec['as_of_ms'], now)
        candles = page['candles']
        require(isinstance(candles, list) and len(candles) == size, path + '.candles 数量')
        compare(page, dict(**MARKET, instrument=spec['instrument'], interval=spec['interval'],
                           kind='candles', instrument_type='perpetual', status='current',
                           as_of_ms=cursor, source_time_ms=cursor, observed_at_ms=observed,
                           requested_count=size, missing_count=0, forming_excluded=False,
                           candles=candles), path)
        for j, bar in enumerate(reversed(candles)):
            where = f'{path}.candles[{size - j - 1}]'
            prices = {}
            for key in ('open', 'high', 'low', 'close', 'volume'):
                value = bar[key]
                require(isinstance(value, str) and re.fullmatch(r'[0-9]{1,64}(?:\.[0-9]{1,64})?', value),
                        where + '.' + key)
                prices[key] = value
            compare(bar, dict(open_time_ms=cursor-step, close_time_ms=cursor, **prices), where)
            low, high = Decimal(bar['low']), Decimal(bar['high'])
            require(0 < low <= Decimal(bar['open']) <= high and low <= Decimal(bar['close']) <= high,
                    where + ' OHLC')
            bars.append(bar)
            cursor -= step
    return bars[::-1]


def fixed(value, digits=6):
    return format(value if value else Decimal(0), f'.{digits}f')


def returns(first, last):
    return (last / first - 1) * 100


def distribution(values):
    ordered = sorted(values)
    n = len(values)

    def quantile(q):
        index, weight = divmod((n - 1) * q, 100)
        a = ordered[index]
        b = ordered[min(index + 1, n - 1)]
        return fixed(a + (b - a) * weight / 100)

    return dict(count=n, positive=sum(v > 0 for v in values), flat=values.count(0),
                mean_pct=fixed(sum(values, Decimal(0)) / n), min_pct=quantile(0),
                p25_pct=quantile(25), median_pct=quantile(50), p75_pct=quantile(75), max_pct=quantile(100))


def statistics(outcomes):
    matrix = [[0] * 3 for _ in SIGNS]
    for day, week in outcomes:
        matrix[int(day.compare(0)) + 1][int(week.compare(0)) + 1] += 1
    days, weeks = zip(*outcomes)
    return dict(after_24h=distribution(days), after_7d=distribution(weeks),
                joint=dict(day_rows=SIGNS, week_columns=SIGNS, counts=matrix))


def calculate_report(spec, bars):
    step = STEPS[spec['interval']]
    day = DAY // step
    week = day * 7
    length = (spec['end_ms'] - spec['start_ms']) // step + 1
    ref = len(bars) - length
    # The last eligible 7d close equals the first reference open at most.
    eligible = range(length, ref - week)
    require(len(eligible), '无符合时间边界的历史窗口')
    closes = [Decimal(b['close']) for b in bars]
    volumes = [Decimal(b['volume']) for b in bars]
    features = [()]
    for i in range(1, len(bars)):
        feature = (returns(closes[i-1], closes[i]),)
        if spec['include_volume']:
            a, b = volumes[i-1:i+1]
            feature += ((b-a)/(a+b) if a or b else Decimal(0),)
        features.append(feature)
    reference_features = features[ref:]

    def score(end):
        total = Decimal(0)
        for j, target in enumerate(reference_features, end-length+1):
            for x, y in zip(target, features[j]):
                delta = x - y
                total += delta * delta
        return total

    outcomes = {i: (returns(closes[i], closes[i+day]), returns(closes[i], closes[i+week]))
                for i in eligible}
    chosen = []
    matches = []
    for square, i in sorted((score(i), i) for i in eligible):
        if any(abs(i-k) < length + week for k in chosen):
            continue
        chosen.append(i)
        d, w = outcomes[i]
        matches.append(dict(start_ms=bars[i-length+1]['open_time_ms'], end_ms=bars[i]['close_time_ms'],
                            distance=fixed((square / length).sqrt(), 8), close=bars[i]['close'],
                            close_24h=bars[i+day]['close'], return_24h_pct=fixed(d),
                            close_7d=bars[i+week]['close'], return_7d_pct=fixed(w)))
        if len(matches) == 20:
            break
    volume = format(sum(volumes[ref:], Decimal(0)), 'f')
    if '.' in volume:
        volume = volume.rstrip('0').rstrip('.')
    return dict(**MARKET, spec=spec, instrument=spec['instrument'], interval=spec['interval'],
                method='return-pp-volume-delta-over-sum-rmse-v1' if spec['include_volume'] else 'return-pp-rmse-v1',
                start_ms=bars[0]['open_time_ms'], cutoff_ms=bars[-1]['close_time_ms'], bars=len(bars),
                candidates=len(eligible), requested_matches=20, reference_volume=volume,
                reference_returns_pct=[fixed(row[0], 8) for row in reference_features],
                reference_volume_changes=[fixed(row[1], 8) for row in reference_features if len(row) == 2],
                matches=matches, baseline=dict(overlapping=True, **statistics(outcomes.values())),
                **statistics([outcomes[i] for i in chosen]))


def build_summary(report, legacy=False):
    # Reconstruct the v1 display text so unverified free text never enters exports.
    s = report['spec']
    closest = report['matches'][0]
    baseline = report['baseline']

    def minute(ms):
        return utc(ms)[:16].replace('T', ' ')

    def compact(text):
        return text if len(text) <= 18 else format(Decimal(text), '.8e')

    def stats(d):
        if legacy:
            return (f"涨{d['positive']}/{d['count']}，平{d['flat']}，均值{compact(d['mean_pct'])}%，"
                    f"中位{compact(d['median_pct'])}%，四分位区间[{compact(d['p25_pct'])},{compact(d['p75_pct'])}]%")
        return (f"中位数 {compact(d['median_pct'])}%，上涨 {d['positive']}/{d['count']}，持平 {d['flat']}。"
                f"均值 {compact(d['mean_pct'])}%，中间一半落在 {compact(d['p25_pct'])}% 至 {compact(d['p75_pct'])}%。")

    if legacy:
        counts = json.dumps(report['joint']['counts'], separators=(',', ':'))
        method = (f"及量变（量差/两量之和，双零记0，选区总量{compact(report['reference_volume'])} {s['instrument']}），"
                  '按每根两项差平方和的均值开方排序。' if s['include_volume'] else '按均方根差排序，未用成交量。')
        return (f"Hyperliquid 主网永续 {s['instrument']} {s['interval']}，UTC 首尾开盘 {minute(s['start_ms'])} 至 {minute(s['end_ms'])}，"
                f"{len(report['reference_returns_pct'])} 根，末收 {minute(report['cutoff_ms'])}。"
                f"截至 {utc(s['as_of_ms'])}，从末收回看 {s['lookback_days']} 天（{minute(report['start_ms'])} 起）。逐根前收收益率（百分点）{method}"
                f"从 {report['candidates']} 个窗口依次取最近 {len(report['matches'])} 个，形态及后7天收益区间互不重叠，均在选区开始前或当时结束。"
                f"相对形态末收，24小时{stats(report['after_24h'])}，7天{stats(report['after_7d'])}。方向计数（行24小时、列7天，均跌平涨）{counts}。"
                f"最近邻末收 {minute(closest['end_ms'])}，距离{compact(closest['distance'])}，24小时{compact(closest['return_24h_pct'])}%，"
                f"7天{compact(closest['return_7d_pct'])}%。全体窗口基准（含近邻，可重叠）24小时{stats(baseline['after_24h'])}，"
                f"7天{stats(baseline['after_7d'])}。历史样本有限且可能相关，未扣费用和资金费，终点收益不代表期间路径或未来概率。")

    direction = '，'.join(f"{label}后 {'/'.join(map(str, row))}"
                         for label, row in zip('跌平涨', report['joint']['counts']))
    method = (f"逐根比较前收收益率（百分点）和量变（量差除以两量之和，双零记 0），按每根两项差平方和的均值开方排序。"
              f"选区总量 {compact(report['reference_volume'])} {s['instrument']}。" if s['include_volume'] else
              '按逐根前收收益率（百分点）的均方根差排序，未用成交量。')
    return '\n'.join([
        f"{s['instrument']} {s['interval']} · {len(report['matches'])} 个相似样本 · {'量价' if s['include_volume'] else '仅价格'}",
        f"24小时　{stats(report['after_24h'])}", f"7天　{stats(report['after_7d'])}",
        f'按首日方向分组，第 7 天跌/平/涨的样本数分别为{direction}。均与形态末收比较。',
        f"\n全体 {report['candidates']} 个窗口基准（含近邻，可重叠）",
        f"24小时　{stats(baseline['after_24h'])}", f"7天　{stats(baseline['after_7d'])}",
        f"\n最相似窗口收于 {minute(closest['end_ms'])} UTC，距离 {compact(closest['distance'])}。"
        f"24 小时收益 {compact(closest['return_24h_pct'])}%，7 天收益 {compact(closest['return_7d_pct'])}%。",
        f"Hyperliquid 主网永续，选区首尾开盘 {minute(s['start_ms'])} 至 {minute(s['end_ms'])} UTC，"
        f"共 {len(report['reference_returns_pct'])} 根。末收 {minute(report['cutoff_ms'])} UTC，"
        f"回看 {s['lookback_days']} 天，始于 {minute(report['start_ms'])} UTC。图表截面 {utc(s['as_of_ms'])}。",
        method, '各入选形态及后续 7 天互不重叠，最迟止于选区开始时。样本有限且可能相关，未扣费用和资金费。终点收益不能说明期间路径或未来概率。',
    ])


def verify_response(response, task, revision):
    now = time.time_ns() // 1_000_000
    study, selection, artifact = (response[k] for k in ('study', 'selection', 'artifact'))
    compare(response, dict(schema_version=1, study=study, selection=selection, artifact=artifact), 'response')
    require(study['status'] == 'completed' and isinstance(artifact, dict), '该版本没有已完成的研究证据')
    interval = selection['interval']
    instrument = selection['instrument']
    require(interval in STEPS and instrument in INSTRUMENTS, '选区品种或周期')
    start = integer(selection['start_ms'], 'start_ms', 1)
    end = integer(selection['end_ms'], 'end_ms', start+1)
    as_of = integer(selection['as_of_ms'], 'as_of_ms', end + STEPS[interval], now)
    require(start % STEPS[interval] == end % STEPS[interval] == 0, 'UTC 对齐')
    for key in ('start_price', 'end_price'):
        price = selection[key]
        require(isinstance(price, str) and re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?', price)
                and price != '0', key)
        whole, _, fraction = price.partition('.')
        require(not fraction or (len(fraction) <= INSTRUMENTS[instrument]
                                 and len((whole + fraction).lstrip('0')) <= 5), key)
    require(selection['start_price'] != selection['end_price'], '选区高度')
    window = dict(interval=interval, start_ms=start, end_ms=end)
    compare(selection, dict(**window, instrument=instrument, kind='rectangle', as_of_ms=as_of,
                            annotation_index=integer(selection['annotation_index'], 'annotation_index'),
                            start_price=selection['start_price'], end_price=selection['end_price']), 'selection')
    instruments = study['instruments']
    require(isinstance(instruments, list) and instruments and len(set(instruments)) == len(instruments)
            and set(instruments) <= INSTRUMENTS.keys(), 'study.instruments')
    days = integer(study['lookback_days'], 'lookback_days', 7, 365)
    volume = study['include_volume']
    require(type(volume) is bool, 'include_volume')
    created = integer(study['created_at_ms'], 'created_at_ms', 0, now)
    updated = integer(study['updated_at_ms'], 'updated_at_ms', created, now)
    progress = len(instruments) * (1 + (days * (DAY // STEPS[interval]) + 99) // 100)
    identity = dict(task_ref=reference(task), revision=integer(revision, 'revision', 1))
    expected_study = dict(**identity, **window, instruments=instruments, lookback_days=days, include_volume=volume,
                          status='completed', created_at_ms=created, updated_at_ms=updated, completed_pages=progress,
                          total_pages=progress, summary=study['summary'])
    if 'highlights' in study:
        expected_study['highlights'] = []
    results = artifact['results']
    compare(artifact, dict(schema_version=1, **identity, selection=selection, results=results), 'artifact')
    require(isinstance(results, list) and len(results) == len(instruments), 'artifact.results 数量')
    summaries = []
    with localcontext() as ctx:
        ctx.prec = 40
        ctx.rounding = ROUND_HALF_UP
        for name, result in zip(instruments, results):
            spec = dict(**window, instrument=name, as_of_ms=as_of, lookback_days=days, include_volume=volume)
            try:
                bars = read_bars(result['data'], spec, now)
                report = calculate_report(spec, bars)
                summary = build_summary(report, legacy='\n' not in result['summary'])
                compare(result, dict(data=result['data'], report=report, summary=summary), 'result')
                if 'highlights' in expected_study:
                    expected_study['highlights'].append(dict(instrument=name, samples=len(report['matches']),
                        median_24h_pct=report['after_24h']['median_pct'], median_7d_pct=report['after_7d']['median_pct']))
            except Invalid as exc:
                raise Invalid(f'{name} {exc}') from None
            summaries.append(summary)
    expected_study['summary'] = '\n\n'.join(summaries)
    compare(study, expected_study, 'study')


def parse_json(raw):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), 'JSON 键重复')
        return obj

    return json.loads(raw, object_pairs_hook=unique)


def fetch_response(session, task, revision):
    port = integer(int(os.environ['API_PORT']), 'API_PORT', 1, 65535)
    token = os.environ['API_AUTH_TOKEN']
    require(token and '\r' not in token and '\n' not in token, 'API_AUTH_TOKEN')
    path = f'/v1/sessions/{reference(session)}/studies/{reference(task)}?revision={integer(revision, "revision", 1)}'
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        conn.request('GET', path, headers={'Authorization': 'Bearer ' + token})
        response = conn.getresponse()
        require(response.status == 200, f'HTTP {response.status}')
        return parse_json(response.read())
    finally:
        conn.close()


def digest(payload):
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return hashlib.sha256(encoded).hexdigest()


def read_member(directory, name):
    path = directory / name
    try:
        require(not path.is_symlink() and path.is_file(), f'{name} 缺失或不是普通文件')
        return path.read_bytes()
    except OSError as exc:
        raise Invalid(f'{name} 读取失败，{type(exc).__name__}') from exc


def verify_file(path, expected):
    directory = path.is_dir()
    bundle = parse_json(read_member(path, 'evidence.json') if directory else path.read_bytes())
    checksum = bundle.pop('sha256')
    session = reference(bundle.pop('session_ref'))
    study = bundle['study']
    verify_response(bundle, study['task_ref'], study['revision'])
    bundle['session_ref'] = session
    actual = digest(bundle)
    require(checksum == actual and (expected is None or actual == expected), 'SHA-256 不一致')
    if directory:
        bundle['sha256'] = actual
        for name, content in derived_files(bundle):
            require(read_member(path, name) == content.encode('utf-8'), f'{name} 内容不一致')
    return actual


def render_markdown(bundle):
    study, selection = bundle['study'], bundle['selection']
    lines = ['# 图表选区研究', '', f"会话 `{bundle['session_ref']}`  ·  原输入消息 / 任务 `{study['task_ref']}`  ·  版本 {study['revision']}",
             '', f"原图 {selection['instrument']}，矩形索引 {selection['annotation_index']}，"
             f"两角价格 {selection['start_price']} 和 {selection['end_price']}。价格边界仅用于定位。",
             '', f"研究更新于 {utc(study['updated_at_ms'])}。以下时间均为 UTC。",
             '', f"证据 SHA-256 `{bundle['sha256']}`", '']
    for result in bundle['artifact']['results']:
        r = result['report']
        with localcontext() as ctx:
            ctx.rounding = ROUND_HALF_UP
            summary = build_summary(r)
        title = summary.splitlines()[0]
        details = summary.rsplit('\n\n', 1)[1]
        lines.extend([f'## {title}', '', details.replace('\n', '\n\n'), '',
                      '收益分布（%，按形态末收计算，基准含近邻且可重叠）', '',
                      '|样本|终点|数量|涨|平|跌|均值|最小|P25|中位数|P75|最大|',
                      '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'])
        for label, group in [('近邻', r), ('基准', r['baseline'])]:
            for horizon in ('24h', '7d'):
                d = group['after_' + horizon]
                down = d['count'] - d['positive'] - d['flat']
                lines.append(f"|{label}|{horizon}|{d['count']}|{d['positive']}|{d['flat']}|{down}|{d['mean_pct']}|"
                             f"{d['min_pct']}|{d['p25_pct']}|{d['median_pct']}|{d['p75_pct']}|{d['max_pct']}|")
        lines.extend(['', '联合计数（列为第 7 天方向）', '', '|样本|24 小时方向|跌|平|涨|', '|---|---|---:|---:|---:|'])
        for label, group in [('近邻', r), ('基准', r['baseline'])]:
            for direction, row in zip('跌平涨', group['joint']['counts']):
                lines.append(f"|{label}|{direction}|{'|'.join(map(str, row))}|")
        lines.append('')
    return '\n'.join(lines)


def derived_files(bundle):
    yield 'summary.md', render_markdown(bundle)
    f = io.StringIO(newline='')
    writer = csv.writer(f)
    writer.writerow(['instrument', 'interval', 'rank', 'start_utc', 'end_utc', 'distance', 'close',
                     'close_24h', 'return_24h_pct', 'close_7d', 'return_7d_pct'])
    for result in bundle['artifact']['results']:
        report = result['report']
        for rank, m in enumerate(report['matches'], 1):
            writer.writerow([report['instrument'], report['interval'], rank, utc(m['start_ms']), utc(m['end_ms']),
                             m['distance'], m['close'], m['close_24h'], m['return_24h_pct'],
                             m['close_7d'], m['return_7d_pct']])
    yield 'matches.csv', f.getvalue()


def export_study(session, task, revision, output):
    require(not os.path.lexists(output), '输出路径已存在')
    response = fetch_response(session, task, revision)
    verify_response(response, task, revision)
    bundle = dict(session_ref=session, **response)
    bundle['sha256'] = digest(bundle)
    output.mkdir(mode=0o700)

    def create(name):
        return open(output / name, 'x', encoding='utf-8', newline='',
                    opener=lambda path, flags: os.open(path, flags, 0o600))

    with create('evidence.json') as f:
        json.dump(bundle, f, ensure_ascii=False, indent=2)
    for name, content in derived_files(bundle):
        with create(name) as f:
            f.write(content)
    return bundle['sha256']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export', help='从桌面 API 导出到新目录')
    export.add_argument('--session', required=True)
    export.add_argument('--task', required=True)
    export.add_argument('--revision', required=True, type=int)
    export.add_argument('--out', type=Path, required=True)
    verify = commands.add_parser('verify', help='离线复算 JSON 或校验整个导出目录')
    verify.add_argument('file', type=Path, metavar='JSON或导出目录')
    verify.add_argument('--sha256', help='独立保存的导出摘要')
    args = parser.parse_args()
    try:
        if args.command == 'export':
            checksum = export_study(args.session, args.task, args.revision, args.out)
        else:
            checksum = verify_file(args.file, args.sha256)
    except Invalid as exc:
        print(f'失败，{exc}', file=sys.stderr)
        return 1
    except (ValueError, KeyError, TypeError, AttributeError, ArithmeticError, RecursionError,
            OSError, http.client.HTTPException) as exc:
        print(f'失败，{type(exc).__name__}。请检查环境变量、连接、JSON 字段和文件权限。', file=sys.stderr)
        return 1
    print(f'全部品种复算通过，SHA-256 {checksum}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
