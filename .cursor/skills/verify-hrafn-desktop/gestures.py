#!/usr/bin/env python3
"""Report independently witnessed counterexamples. Never promote a drag to a hover."""
import argparse
import json
from collections import Counter
from pathlib import Path

import numpy as np
from PIL import Image

from compare import SPEC, box, check, delta, read_recording
from witness import connected_fill


def measure_drag(recording):
    meta,groups,times = recording
    before,press,drag,back,release = groups
    y = meta['zone'][1]
    x0,top,w,h = meta['anchor']
    scale = meta['scale']
    anchor_x = (x0+w/2)*scale-meta['roi'][0]
    anchor_y = (top+h)*scale-meta['roi'][1]
    hot = np.s_[int(np.ceil(top*scale)):int(anchor_y),int(np.ceil(x0*scale)):int((x0+w)*scale)]
    rest = release[-1]
    shown = drag[-1]
    transition = delta(shown,rest)
    hot_pixels = int(transition[hot].sum())
    transition[:y] = False
    check(hot_pixels and np.any(transition), 'no local button and overlay response')
    check(all(e.get('exposed') for e in meta['events']), 'input occlusion or no AX hit evidence')
    check(np.array_equal(back[-1][hot],rest[hot]), 'button changed on release')
    color,fill = connected_fill(shown,transition)
    bounds = box(fill)
    check(bounds is not None,'no fill')
    left,t,right,b = bounds
    relative = [(left+right)/2-anchor_x,t-anchor_y,right-left,b-t]
    region = np.s_[y:, :]
    # Require a clean pre-appearance witness at every attributed pixel.
    stable = np.zeros_like(transition)
    pre = []
    for j,frame in enumerate(drag):
        if np.array_equal(frame[fill],shown[fill]):
            break
        matches = ~delta(frame,rest)
        if matches[fill].all():
            stable |= matches
            pre.append(j)
    check(pre,'overlay not bracketed by clean observations')
    check(all(np.array_equal(img[fill],shown[fill]) for img in drag[-3:]),'no stable held state')
    check(all(np.array_equal(img[fill],rest[fill]) for img in back[-3:]+release),'overlay persists or scene changes at release')
    onset = next((j for j in range(pre[-1]+1,len(drag)) if not np.array_equal(drag[j][fill],rest[fill])),None)
    check(onset is not None,'no onset')
    settled = 1+max(j for j,img in enumerate(drag) if not np.array_equal(img[fill],shown[fill]))
    gone = 1+max((j for j,img in enumerate(back) if not np.array_equal(img[fill],rest[fill])),default=-1)
    def interval(k,index):
        return [times[k][index-1][0] if index else 0,times[k][index][1]]
    stats = dict(held_rgba=color.tolist(),fill_bounds=bounds,relative_center_top_width_height=relative,
                 anchor=meta['anchor'],hover_pixels=hot_pixels,pre_frames=pre,
                 onset_ms=interval(2,onset),settled_ms=interval(2,settled),gone_ms=interval(3,gone),
                 exit_intermediates=sum(not np.array_equal(img[fill],rest[fill]) and not np.array_equal(img[fill],shown[fill]) for img in back),
                 idle_to_release_raw_pixels=int(delta(before[-1],rest).sum()),
                 button_down_raw_pixels=int(delta(before[-1],press[-1]).sum()),
                 drag_to_release_zone_pixels=int(transition[region].sum()))
    return stats, stable, fill


def compare_gesture(name,ref,target,out):
    a,ga,_ = ref
    b,gb,_ = target
    out.mkdir(exist_ok=False)
    for label,(meta,groups,_) in [('reference',ref),('target',target)]:
        for event,frames in zip(meta['events'],groups):
            Image.fromarray(frames[-1]).save(out/f"{label}-{event['name']}.png")
    phase = 2
    diff = delta(ga[phase][-1],gb[phase][-1])
    Image.fromarray(diff.astype('uint8')*255).save(out/'full-diff.png')
    for k in ('profile','icc','scale','os','active','display_id','reduce_motion','label','roi'):
        check(a[k]==b[k], 'different '+k)
    if SPEC['cases'][name]['expected']=='transition':
        def observe_switch(groups,meta):
            idle,first,second,last = [g[-1] for g in groups]
            y = meta['zone'][1]
            x,top,width,height = meta['next_anchor']
            scale = meta['scale']
            dx,dy = meta['roi'][:2]
            hot = np.s_[int(np.ceil(top*scale))-dy:int(np.ceil((top+height)*scale))-dy,
                        int(np.ceil(x*scale))-dx:int(np.ceil((x+width)*scale))-dx]
            result = dict(second_anchor=meta['next_anchor'],second_selector=meta['next_selector'],
                          second_response=int(delta(first[hot],second[hot]).sum()))
            for key,p,q in [('enter',idle,first),('switch',first,second),('second',idle,second),('exit',idle,last)]:
                result[key] = {'button_band':int(delta(p[:y],q[:y]).sum()),'below':int(delta(p[y:],q[y:]).sum()),'full':int(delta(p,q).sum())}
            return result
        changes = [observe_switch(groups,m) for groups,m in [(ga,a),(gb,b)]]
        missing = any(not row['second_response'] or any(not row[step]['button_band'] or not row[step]['below'] for step in ['enter','switch','second']) for row in changes)
        return dict(status='BLOCKED' if missing else 'UNVERIFIED',reference=changes[0],target=changes[1],
                    reason='missing observable transition' if missing else 'second control response observed, content and mutual exclusion unconfirmed')
    r,first,rf = measure_drag(ref)
    s,second,sf = measure_drag(target)
    common = first & second & ~delta(ga[-1][-1],gb[-1][-1])
    certain = common & diff & (rf | sf)
    Image.fromarray(certain.astype('uint8')*255).save(out/'fill-diff.png')
    below = a['zone'][1]
    reasons = []
    if certain.any():
        reasons.append('different RGBA on independently matched background')
    if r['relative_center_top_width_height']!=s['relative_center_top_width_height']:
        reasons.append('dominant fill position or dimensions')
    return dict(status='FAIL' if reasons else 'UNVERIFIED',reference=r,target=s,failures=reasons,
                raw_pixels=int(diff.sum()),below_button_raw_pixels=int(diff[below:].sum()),
                matched_background_fill_diff=int(certain.sum()),matched_background_fill_bounds=box(certain),
                limitations='Rejection witness only. No hover credit. Other overlays, text, shadows and timing require independent verification.')


def evaluate(name,reference,candidate,out,count,sha=None):
    rows = {}
    for i in range(count):
        key = f'{name}-{i}'
        case = SPEC['cases'][name]
        try:
            ref = read_recording(reference/(key+'-alma'),case,0)
            sample = read_recording(candidate/(key+'-preview'),case,1,sha)
            rows[key] = compare_gesture(name,ref,sample,out/key)
        except FileNotFoundError as error:
            missing = Path(error.filename)
            status = 'UNVERIFIED' if missing.name=='trace.json' and not missing.parent.exists() else 'BLOCKED'
            rows[key] = dict(status=status,reason=str(error))
        except (OSError,ValueError,KeyError,IndexError,TypeError) as error:
            rows[key] = dict(status='BLOCKED',reason=str(error))
    return rows


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--case',choices=('drag-toggle','adjacent','online-adjacent'),default='drag-toggle')
    parser.add_argument('--repeat',type=int,choices=range(1,21),default=5)
    args = parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=False)
    result = evaluate(args.case,args.source,args.source,args.out,args.repeat)
    (args.out/'report.json').write_text(json.dumps(result,indent=2))
    totals = Counter(row['status'] for row in result.values())
    print(dict(totals))
    raise SystemExit(1 if totals['FAIL'] else 2 if totals['BLOCKED'] else 3)
