#!/usr/bin/env python3
"""Run counterexamples in memory on captured, pre-product reference frames."""
import argparse
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter
from compare import SPEC, check, compare, read_trace
from entries import inspect_absence
from motion import measure_rectangle
from witness import observe_panel


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('output',type=Path)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True,exist_ok=True)
    try:
        t = read_trace(args.source/'search-0-alma',SPEC['cases']['search'],0)
        negative = read_trace(args.source/'outside-0-alma',SPEC['cases']['outside'],0)
        check(len(negative.enter)>=8 and len(t.enter)>12,'insufficient samples for timed mutations')
        check(t.held.shape == (256,640,4),'unexpected reference size')
        observation = inspect_absence(negative,t)
        check(not observation['frames_changed'],'negative control changed')
        check(np.array_equal(t.before,negative.before),'different initial scenes')
    except (OSError,ValueError,KeyError,IndexError,TypeError) as error:
        with args.output.open('x') as stream:
            json.dump(dict(status='BLOCKED',reason=str(error)),stream,indent=2)
        print('BLOCKED',error)
        return 2
    results = {}

    def exercise(name, mutant, required, positive=True):
        row = compare(t if positive else negative,mutant,positive)
        rejected = row['status']=='FAIL' and required in row['failures'] if required else row['status']=='PASS'
        results[name] = dict(expected=required or 'PASS',observed=row['status'],diff=row['diff_pixels'],
                             causes=row['failures'],blocks=row['blocks'],verified=rejected)

    exercise('original',t,None)
    exercise('negative-control',negative,None,False)
    if not all(row['verified'] for row in results.values()):
        with args.output.open('x') as stream:
            json.dump(dict(status='BLOCKED',reason='reference controls invalid',controls=results),stream,indent=2)
        print('BLOCKED reference controls invalid')
        return 2
    src=t.held
    # A foreground pixel may change after the continuous background has settled.
    timing, _, fill = observe_panel(t)
    rect = timing['bounds']
    left, top, right, bottom = rect
    original = measure_rectangle(t, rect)
    y0, x0 = np.argwhere(~fill[top:bottom, left:right])[0]
    altered = src.copy()
    altered[top+y0, left+x0, 0] ^= 1
    late = replace(t, enter=t.enter[:-4] + [altered, src, src, src])
    shifted = measure_rectangle(late, rect)
    results['late-content-with-stable-fill'] = dict(
        expected='new endpoint after single-pixel change', observed=shifted['settled_ms'],
        verified=bool(original['settled_ms'] and original['settled_ms'][1] < t.onset[-4][0]
                      and np.array_equal(src[fill], altered[fill])
                      and shifted['enter_diff_from_held_px'][-4:] == [1, 0, 0, 0]
                      and shifted['settled_ms'] == [t.onset[-4][0], t.onset[-3][1]]))
    residual = t.before.copy()
    residual[top+y0, left+x0, 3] ^= 1
    missing = measure_rectangle(replace(t, leave=t.leave[:-3]+[residual, t.before, t.before]), rect)
    results['insufficient-restored-rectangle'] = dict(
        expected='no stable exit', observed=missing['gone_ms'],
        verified=missing['gone_ms'] is None and missing['exit_diff_from_before_px'][-3:] == [1, 0, 0])

    def change(name, fn, failure='rgba'):
        frame=src.copy()
        fn(frame)
        check(not np.array_equal(src,frame),name+' made no changes')
        exercise(name,replace(t,enter=t.enter[:-1]+[frame]),failure)

    def shift(a):
        a[74:173] = np.roll(a[74:173],1,axis=1)
    change('offset-one-physical-pixel',shift,'placement')
    x,y,w,h = t.meta['anchor']
    exercise('anchor-only-one-pixel',replace(t,meta={**t.meta,'anchor':[x+0.5,y,w,h]}),'placement')
    def weight(a):
        a[98:125,178:268,:3] = np.asarray(Image.fromarray(a[98:125,178:268,:3]).filter(ImageFilter.MaxFilter(3)))
    def size(a):
        a[98:125,178:268] = src[95,183]
        a[99:123,178:258] = np.asarray(Image.fromarray(src[98:125,178:268]).resize((80,24)))
    def radius(a):
        a[84:94,158:168] = src[86,190]
    def padding(a):
        a[98:125,179:269] = src[98:125,178:268]
    def color(a):
        a[93:98,193:231,2] ^= 1
    def opacity(a):
        a[82:148,152:358] = ((a[82:148,152:358].astype(np.uint16)*19+t.before[82:148,152:358])//20).astype('uint8')
    def shortcut(a):
        a[94:129,277:334] = src[95,183]
    def clipped(a):
        a[74:173,339:] = t.before[74:173,339:]
    def shadow(a):
        a[82:84,152:358] = t.before[82:84,152:358]
    def duplicate(a):
        a[82:148,390:596] = src[82:148,152:358]
    for name,fn in [('font-weight',weight),('font-size',size),('square-corner',radius),('padding',padding),
                    ('background-one-level',color),('opacity',opacity),('shortcut-removed',shortcut),
                    ('edge-clipped',clipped),('shadow',shadow),('duplicate',duplicate)]:
        change(name,fn)
    exercise('delayed-visible-same-endpoints',replace(t,enter=[t.before]*12+t.enter[:-12]),'onset_ms')
    exercise('stuck-after-leave',replace(t,leave=[src]*len(t.leave)),'not restored')
    exercise('missing-with-hover',replace(t,enter=[np.concatenate([src[:74],t.before[74:]])]*len(t.enter)),'missing tooltip')
    exercise('no-entry-animation',replace(t,enter=[src]*len(t.enter)),'entry_intermediate')
    exercise('no-exit-animation',replace(t,leave=[t.before]*len(t.leave)),'exit_intermediate')
    bad=t.enter.copy(); bad[len(bad)//2]=t.before
    exercise('one-frame-flicker-same-endpoints',replace(t,enter=bad),'motion or unexpected overlay')
    bad=negative.enter.copy();bad[len(bad)//2]=src
    exercise('forbidden-transient-tooltip',replace(negative,enter=bad),'unexpected tooltip',False)
    def low(frame):
        frame[173:239,152:358] = src[82:148,152:358]
        return frame
    change('second-tip-below-original-zone',low)
    bad=negative.enter.copy(); bad[7]=low(bad[7].copy())
    exercise('forbidden-below-original-zone',replace(negative,enter=bad),'unexpected tooltip',False)
    exercise('low-residual',replace(t,leave=[low(f.copy()) for f in t.leave]),'not restored')
    exercise('permanent-tooltip',replace(negative,before=src,idle=[src]*len(negative.idle),
             enter=[src]*len(negative.enter),leave=[src]*len(negative.leave)),'initial state or idle changed',False)
    exercise('idle-flicker',replace(t,idle=[src]+t.idle[1:]),'initial state or idle changed')
    bad=t.enter.copy(); bad[len(bad)//2]=t.before
    jitter=[(lo+0.001,hi+0.001) for lo,hi in t.onset]
    exercise('independent-clock-flicker',replace(t,enter=bad,onset=jitter),'motion or unexpected overlay')
    altered=t.held.copy();altered[42,252,0]^=1
    exercise('hover-color-one-level',replace(t,enter=t.enter[:-1]+[altered],onset=jitter),'hover state')
    exercise('slow-motion',replace(t,enter=[t.enter[i//3] for i in range(len(t.enter))],onset=jitter),'settled_ms')
    altered=t.held.copy();altered[235,78,1]^=1
    exercise('unknown-avatar-pixel',replace(t,enter=t.enter[:-1]+[altered]),'rgba')
    exercise('fractional-anchor',replace(t,meta={**t.meta,'anchor':[x,y+0.125,w,h]}),'placement')
    for name,source,point,cause in [('forbidden-top',negative,(5,5),'unexpected tooltip'),
                                    ('forbidden-button',negative,(42,252),'unexpected button response'),
                                    ('top-outside-anchor',t,(5,5),'rgba')]:
        altered=source.held.copy()
        altered[point[0],point[1],0]^=1
        exercise(name,replace(source,enter=source.enter[:-1]+[altered]),cause,source is t)
    restored = replace(t,leave=t.leave[:-3]+[t.before]*3)
    drift = t.before.copy()
    drift[0,0,0] ^= 1
    for name,frame,status,cause in [('cross-stuck',src,'FAIL','not restored'),
                                    ('cross-unrelated-drift',drift,'BLOCKED','unresolved raw restoration difference')]:
        candidate = replace(restored,meta={**t.meta,'bundle':'test-cross-branch'},leave=[frame]*len(t.leave))
        row = compare(restored,candidate,True)
        results[name] = dict(expected=cause,observed=row['status'],causes=row['failures'],blocks=row['blocks'],
                             verified=row['status']==status and cause in row['failures']+row['blocks'])
    with args.output.open('x') as f:
        json.dump(results,f,indent=2)
    missed = [name for name,row in results.items() if not row['verified']]
    print('FAIL' if missed else 'PASS',len(results)-2,'counterexamples, 2 controls. Missed:',missed)
    return int(bool(missed))


if __name__=='__main__':
    raise SystemExit(main())
