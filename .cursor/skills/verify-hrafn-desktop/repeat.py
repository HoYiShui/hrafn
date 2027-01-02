#!/usr/bin/env python3
"""Compare each independent pair of native reference recordings, including motion diagnostics."""
import argparse
import itertools
import json
from dataclasses import replace
from pathlib import Path

import numpy as np

from compare import SPEC,box,compare,delta,read_trace


def compare_frames(ref,other):
    samples = [(ref.before,other.before),(ref.held,other.held),(ref.leave[-1],other.leave[-1])]
    masks = [delta(a,b) for a,b in samples]
    return {key:dict(px=int(mask.sum()),bounds=box(mask))
            for key,mask in zip(('before','shown','after'),masks)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--cases',type=lambda text:text.split(','))
    parser.add_argument('--side',choices=('alma','preview'),default='alma')
    args = parser.parse_args()
    side = int(args.side=='preview')
    results = {}
    supported = {name for name,case in SPEC['cases'].items() if case['expected'] in ('present','absent')}
    for name in set(args.cases or []) - supported:
        results[name] = dict(status='BLOCKED',stable_visual='BLOCKED',reason='unsupported repeatability case')
    for name,case in SPEC['cases'].items():
        if args.cases and name not in args.cases:
            continue
        if case['expected'] not in ('present','absent'):
            continue
        pos = case['expected']=='present'
        try:
            traces = [read_trace(args.source/f'{name}-{i}-{args.side}',case,side) for i in range(5)]
        except (OSError,ValueError,KeyError,IndexError,TypeError) as error:
            results[name] = dict(status='BLOCKED',stable_visual='BLOCKED',reason=str(error))
            continue
        if len({(t.meta['pid'],t.meta['window'],t.meta['time']) for t in traces}) != 5 or len({(t.meta['pid'],t.meta['window']) for t in traces}) != 1:
            results[name] = dict(status='BLOCKED',stable_visual='BLOCKED',reason='duplicate trial or different process/window')
            continue
        cycles = [dict(residual_px=int(delta(t.before,t.leave[-1]).sum()),
                       idle_changed=any(not np.array_equal(t.before,f) for f in t.idle),
                       response=any(not np.array_equal(t.before,f) for f in t.enter+t.leave)) for t in traces]
        calibration = frozenset.union(*(t.avatar for t in traces))
        for i,j in itertools.combinations(range(5),2):
            ref,other = traces[i],traces[j]
            raw = compare_frames(ref,other)
            pair = [cycles[i],cycles[j]]
            unstable = any(c['idle_changed'] or c['residual_px'] or c['response']!=pos for c in pair)
            if side:
                row = dict(status='UNVERIFIED',stable_visual='UNVERIFIED',scope='Preview endpoints only')
            else:
                row = compare(ref,other,pos,calibration=calibration)
            row.update(raw=raw,cycles=pair,endpoints_identical=all(p['px']==0 for p in raw.values()))
            if unstable:
                row.update(status='BLOCKED',stable_visual='BLOCKED',reason='unresolved idle, response or restoration')
            if pos and not side:
                changed = other.enter.copy()
                changed[len(changed)//2] = other.before
                result = compare(ref,replace(other,enter=changed),True,calibration=calibration)
                row['flicker_rejected'] = result['status']=='FAIL' and 'motion or unexpected overlay' in result['failures']
            results[f'{name}-{i}-vs-{j}'] = row
    with args.output.open('x') as stream:
        json.dump(results,stream,indent=2)
    count = sum('-vs-' in key for key in results)
    still = sum(row['stable_visual']=='PASS' for row in results.values())
    missed = [k for k,row in results.items() if not row.get('flicker_rejected',True)]
    blocked = [k for k,row in results.items() if row['status']=='BLOCKED']
    identical = sum(bool(row.get('endpoints_identical')) for row in results.values())
    print(f'{identical}/{count} identical endpoints. {still} stable checks passed. Flicker unconfirmed: {missed}. Blocked: {blocked}')
    if any(row['status']=='FAIL' for row in results.values()):
        return 1
    if blocked or not count:
        return 2
    if missed:
        return 1
    return 3 if any(row['status']=='UNVERIFIED' for row in results.values()) else 0


if __name__=='__main__':
    raise SystemExit(main())
