#!/usr/bin/env python3
"""Measure the recorded click/Escape sequence. Never grant component parity."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image

from compare import SPEC, check, delta, read_trace


PHASES = ('hover', 'clicked', 'escape', 'recovered', 'neutral')
REGIONS = {
    'button': (389, 20, 441, 71),
    'tip': (323, 86, 502, 134),
    'expanded_tip': (305, 72, 525, 159),
    'body': (550, 180, 2810, 1320),
}


def validate_search_events(rows, binding, anchor):
    check([s['phase'] for s in rows] == list(PHASES), 'incomplete phase order')
    events = rows[-1]['events']
    check([e['type'] for e in events] == [5, 1, 2, 10, 11, 5, 5, 5], 'unexpected input sequence')
    check([e['key'] for e in events[3:5]] == [53, 53], 'missing Escape press or release')
    left, top, width, height = binding['bounds']
    check(binding['scale'] == SPEC['scale'] and [width, height] == SPEC['window_pt'], 'geometry changed')
    x, y, w, h = anchor
    center = [left+x+w/2, top+y+h/2]
    outside = events[5]['point']
    check(left <= outside[0] < left+width and top <= outside[1] < top+height, 'outside window')
    check(not (left+x <= outside[0] < left+x+w and top+y <= outside[1] < top+y+h), 'no exit')
    check([e['point'] for e in events] == [center]*5 + [outside, center, outside], 'unexpected pointer movement')
    stamps = [e['timestamp_ns'] for e in events]
    check(all(b > a for a, b in zip(stamps, stamps[1:])), 'event order')
    for row, count in zip(rows, (1, 3, 5, 7, 8), strict=True):
        check(all(row[k] == binding[k] for k in ('pid', 'window')), 'window changed')
        check(row['events'] == events[:count], 'receipt prefix changed')
        taken = row['uptime'] * 1e9
        check(stamps[count-1] <= taken and (count == 8 or taken < stamps[count]), 'wrong phase time')


def measure_recovery(directory, rows, side, destination):
    full_size = tuple(n * SPEC['scale'] for n in SPEC['window_pt'])
    check(all(x >= 0 and y >= 0 and r <= full_size[0] and b <= full_size[1]
              for x, y, r, b in REGIONS.values()), 'recovery region outside window')

    def load(row):
        check(row['file'] == f"{side}-{row['phase']}.png", 'unexpected frame name')
        path = directory / row['file']
        if 'sha256' in row:
            check(hashlib.sha256(path.read_bytes()).hexdigest() == row['sha256'], 'frame hash mismatch')
        with Image.open(path) as image:
            check(image.format == 'PNG' and image.size == full_size, 'expected full window PNG')
            return np.asarray(image.convert('RGBA'))

    hover = load(rows[0])
    report = {}
    for row in rows[1:]:
        diff = delta(hover, load(row))
        counts = {k: int(diff[y:b, x:r].sum()) for k, (x, y, r, b) in REGIONS.items()}
        counts['window'] = int(diff.sum())
        report[row['phase']] = counts
        Image.fromarray(diff).save(destination / f"{side}-hover-vs-{row['phase']}.png")
    check(report['clicked']['body'] > 0, 'no visible body response to click')
    check(all(report['neutral'][k] > 0 for k in ('button', 'tip')), 'missing positive control')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path, help='directory containing doctor, click and native')
    parser.add_argument('out', type=Path)
    parser.add_argument('--legacy', action='store_true', help='unhashed historical click diagnostics')
    args = parser.parse_args()
    args.out.mkdir()
    result = {'status': 'UNVERIFIED', 'regions': REGIONS, 'legacy': args.legacy,
              'scope': 'Same-side recovery only. Inspect original windows, interference, focus and timing separately.'}
    try:
        log = json.loads((args.run/'click/receipt.json').read_text())
        check(len(log) == 10, 'unexpected phase count')
        for index, side in enumerate(('alma', 'preview')):
            binding = json.loads((args.run/'doctor'/f'{side}.json').read_text())
            case = SPEC['cases']['search']
            trace = read_trace(args.run/'native'/f'search-0-{side}', case, index, binding['sha256']).meta
            check(all(trace[k] == binding[k] for k in ('pid', 'window', 'sha256', 'bounds', 'scale', 'display_id', 'profile')), 'search binding changed')
            check(trace['anchor'] == case['anchors'][index] and trace['label'] == case['label'], 'different search control')
            rows = [s for s in log if s['side'] == side]
            if not args.legacy:
                check(all(r['anchor'] == trace['anchor'] and r['sha256'] for r in rows), 'unbound frame')
            validate_search_events(rows, binding, trace['anchor'])
            result[side] = measure_recovery(args.run/'click', rows, side, args.out)
        if any(result[s][phase][k] for s in ('alma', 'preview') for phase in ('escape', 'recovered') for k in ('button', 'tip')):
            result['status'] = 'FAIL'
    except (OSError, ValueError, KeyError, IndexError, TypeError, AssertionError, RuntimeError) as error:
        result.update(status='BLOCKED', reason=str(error))
    (args.out/'report.json').write_text(json.dumps(result, indent=2)+'\n')
    print(result['status'], result.get('reason', ''))
    return {'FAIL': 1, 'BLOCKED': 2, 'UNVERIFIED': 3}[result['status']]


if __name__ == '__main__':
    raise SystemExit(main())
