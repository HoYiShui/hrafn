#!/usr/bin/env python3
"""Describe observed motion from native traces. Never promotes a verdict to PASS."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from compare import SPEC, box, check, delta, read_trace
from witness import observe_panel


def samples(trace, frames, times, fill):
    # Projection in captured channel space is descriptive. It is not CSS opacity.
    base = trace.before[fill].astype(float)
    direction = trace.held[fill].astype(float) - base
    energy = float(np.sum(direction * direction))
    check(energy > 0, 'no stable signal')
    previous = None
    observations = []
    for frame, interval in zip(frames, times, strict=True):
        signal = frame[fill].astype(float) - base
        response = float(np.sum(signal * direction)) / energy
        row = trace.meta['zone'][1]
        rect = box(delta(frame, trace.before)[row:])
        if rect:
            rect[1] += row
            rect[3] += row
        observations.append(dict(capture_ms=interval, response=response,
                                 changed_bounds_below_anchor=rect,
                                 same_as_previous_capture=None if previous is None else bool(np.array_equal(previous, frame))))
        previous = frame
    return observations


def measure_rectangle(trace, bounds):
    """Measure every RGBA pixel in the fill's bounding box, including glyphs and corners."""
    left, top, right, bottom = bounds
    rect = np.s_[top:bottom, left:right]

    def endpoint(frames, times, target):
        errors = [int(delta(frame[rect], target[rect]).sum()) for frame in frames]
        last = max((i for i, error in enumerate(errors) if error), default=-1)
        interval = None
        if len(errors) - last - 1 >= 3:
            interval = [times[last][0] if last >= 0 else 0, times[last + 1][1]]
        return interval, errors

    settled, enter = endpoint(trace.enter, trace.onset, trace.held)
    gone, leave = endpoint(trace.leave, trace.departure, trace.before)
    first = next((i for i, frame in enumerate(trace.enter)
                  if np.any(delta(frame[rect], trace.before[rect]))), None)
    changed = None if first is None else [trace.onset[first-1][0] if first else 0, trace.onset[first][1]]
    return dict(bounds=bounds, first_change_ms=changed, settled_ms=settled, gone_ms=gone,
                enter_diff_from_held_px=enter, exit_diff_from_before_px=leave)


def describe(trace):
    timing, _, fill = observe_panel(trace)
    return dict(timing=timing, rectangle=measure_rectangle(trace, timing['bounds']),
                reduced_motion=trace.meta['reduce_motion'],
                enter=samples(trace, trace.enter, trace.onset, fill),
                exit=samples(trace, trace.leave, trace.departure, fill))


def compare_motion(source, case, repeat, expected):
    ref, target = [read_trace(source / f'{case}-{repeat}-{name}', SPEC['cases'][case], i, expected)
                   for i, name in enumerate(('alma', 'preview'))]
    for key in ('display_id', 'os', 'profile', 'icc', 'scale', 'bounds', 'roi', 'label', 'reduce_motion'):
        check(ref.meta[key] == target.meta[key], 'different ' + key)
    check(ref.meta['label'], 'missing anchor')
    a, b = describe(ref), describe(target)
    separated = []
    for key in ('first_change_ms', 'settled_ms', 'gone_ms'):
        (lo, hi), (left, right) = a['timing'][key], b['timing'][key]
        if hi < left or right < lo:
            separated.append(key)
    rectangle_separated = []
    for key in ('first_change_ms', 'settled_ms', 'gone_ms'):
        ref_interval, target_interval = a['rectangle'][key], b['rectangle'][key]
        if ref_interval and target_interval:
            if ref_interval[1] < target_interval[0] or target_interval[1] < ref_interval[0]:
                rectangle_separated.append(key)
    return dict(status='UNVERIFIED', separated_capture_intervals=separated,
                separated_rectangle_intervals=rectangle_separated, alma=a, preview=b,
                limitation='Timing uses solid fill. Rectangle includes text but omits outer shadow. '
                           'Sampled bounds include unrelated changes and shadows. Capture time is not presentation time. '
                           'Resolve overlap, interruption, handoff, frame pacing and reduce motion separately.')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('source', type=Path)
    p.add_argument('output', type=Path)
    p.add_argument('--release', type=Path, required=True)
    p.add_argument('--cases', default='search,toggle,inside,inside-right,inside-top,inside-bottom')
    p.add_argument('--repeat', type=int, default=1)
    args = p.parse_args()
    if args.repeat < 1:
        p.error('positive repeat required')
    expected = hashlib.sha256(args.release.read_bytes()).hexdigest()
    report = {}
    for name in args.cases.split(','):
        for i in range(args.repeat):
            key = f'{name}-{i}'
            try:
                report[key] = compare_motion(args.source, name, i, expected)
            except (OSError, KeyError, ValueError, TypeError, IndexError) as exc:
                report[key] = dict(status='BLOCKED', reason=str(exc))
            print(key, report[key]['status'], report[key].get('separated_capture_intervals', report[key].get('reason')))
    with args.output.open('x') as stream:
        json.dump(report, stream, indent=2)
    return 2 if any(r['status'] == 'BLOCKED' for r in report.values()) else 3


if __name__ == '__main__':
    raise SystemExit(main())
