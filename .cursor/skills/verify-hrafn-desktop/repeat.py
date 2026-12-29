#!/usr/bin/env python3
"""Compare each independent pair of native reference recordings, including motion diagnostics."""
import argparse
import itertools
import json
from dataclasses import replace
from pathlib import Path

from compare import SPEC,compare,read_trace


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('output',type=Path)
    args = parser.parse_args()
    results = {}
    for name,case in SPEC['cases'].items():
        if case['expected'] not in ('present','absent'):
            continue
        pos = case['expected']=='present'
        try:
            traces = [read_trace(args.source/f'{name}-{i}-alma',case,0) for i in range(5)]
        except (OSError,ValueError,KeyError,IndexError,TypeError) as error:
            results[name] = dict(status='BLOCKED',stable_visual='BLOCKED',reason=str(error))
            continue
        calibration = frozenset.union(*(t.avatar for t in traces))
        for i,j in itertools.combinations(range(5),2):
            ref,other = traces[i],traces[j]
            row = compare(ref,other,pos,calibration=calibration)
            if pos:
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
    print(f'{still}/{count} stable matches. Undetected flicker: {missed}. Blocked: {blocked}')
    if blocked or not count:
        return 2
    if missed or count!=still or any(row['status']=='FAIL' for row in results.values()):
        return 1
    return 3 if any(row['status']=='UNVERIFIED' for row in results.values()) else 0


if __name__=='__main__':
    raise SystemExit(main())
