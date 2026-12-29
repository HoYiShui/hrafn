#!/usr/bin/env python3
"""Exercise the local Alma panel comparison on separate live recordings."""
import argparse
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
from compare import SPEC, anchor_slice, box, check, delta, read_trace, relative
from witness import connected_fill


def panel(t):
    changed = delta(t.before,t.held)
    anchor = anchor_slice(t)
    check(changed[anchor].any(),'no control response')
    changed[anchor] = False
    _,fill = connected_fill(t.held,changed & ~delta(t.before,t.leave[-1]))
    bounds = box(fill)
    x,y,r,b = bounds
    region = np.s_[y:b,x:r]
    check(r<=anchor[1].start or x>=anchor[1].stop or b<=anchor[0].start or y>=anchor[0].stop,
          'panel intersects button')
    check(all(np.array_equal(f[region],t.before[region]) for f in t.idle+t.leave[-3:]),'panel not restored')
    check(all(np.array_equal(f[region],t.held[region]) for f in t.enter[-3:]),'unstable panel')
    return bounds,region


def validate(ref,test):
    for field in ('pid','window','bounds','scale','profile','icc','display_id','os','reduce_motion','anchor'):
        check(ref.meta[field]==test.meta[field],'different '+field)
    check(ref.meta['time']!=test.meta['time'],'duplicate recording')
    bounds,roi = panel(ref)
    check(all(np.array_equal(f[roi],test.before[roi]) for f in test.leave[-3:]),'panel not restored')
    other,_ = panel(test)
    check(relative(ref,bounds)==relative(test,other),'different placement')
    check(np.array_equal(ref.before[roi],test.before[roi]),'different panel background')
    check(np.array_equal(ref.held[roi],test.held[roi]),'different held pixels')
    for t in (ref,test):
        reached = False
        for f in t.enter:
            if np.array_equal(f[roi],t.held[roi]):
                reached = True
            elif reached:
                raise ValueError('panel changed after settling')
    return bounds


def exercise(ref,test):
    bounds = validate(ref,test)
    x,y,r,b = bounds
    roi = np.s_[y:b,x:r]
    enter = test.enter.copy()
    for i,frame in enumerate(test.enter):
        if np.array_equal(frame[roi],test.held[roi]):
            enter[i] = frame.copy()
            enter[i][(y+b)//2,(x+r)//2,0] ^= 1
    flicker = test.enter.copy()
    check(len(flicker)>=5 and np.array_equal(flicker[-5][roi],test.held[roi]),'no sustained plateau')
    flicker[-4] = test.before
    leave = test.leave.copy()
    leave[-1] = test.held
    failures = {}
    for name,trial,reason in [('one_level',replace(test,enter=enter),'different held pixels'),
                              ('flicker',replace(test,enter=flicker),'panel changed after settling'),
                              ('stuck',replace(test,leave=leave),'panel not restored')]:
        try:
            validate(ref,trial)
        except ValueError as error:
            failures[name] = str(error)
        if failures.get(name)!=reason:
            return dict(status='FAIL',bounds=bounds,mutations=failures,reason='missed or misattributed '+name)
    return dict(status='PASS',bounds=bounds,mutations=failures)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('source',type=Path)
    p.add_argument('out',type=Path)
    p.add_argument('--cases',required=True,nargs='+',choices=['search','toggle','dock','attachment'])
    args = p.parse_args()
    results = {}
    for name in args.cases:
        for i in range(1,5):
            key = f'{name}-0-vs-{i}'
            try:
                a,b = (read_trace(args.source/f'{name}-{j}-alma',SPEC['cases'][name],0) for j in (0,i))
                results[key] = exercise(a,b)
            except (OSError,ValueError,KeyError,IndexError,TypeError) as error:
                results[key] = dict(status='BLOCKED',reason=str(error))
            print(key,results[key]['status'],results[key].get('reason',''))
    with args.out.open('x') as stream:
        json.dump(dict(scope='Alma panel controls only, no product verdict',results=results),stream,indent=2)
    if any(row['status']=='FAIL' for row in results.values()):
        return 1
    return 2 if any(row['status']=='BLOCKED' for row in results.values()) else 0


if __name__=='__main__':
    raise SystemExit(main())
