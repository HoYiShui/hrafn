#!/usr/bin/env python3
"""Record changes outside the actual AX control. Never infer parity from activity."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image

from compare import SPEC, anchor_slice, box, check, delta, read_trace, relative


def inspect_absence(t, control):
    from witness import observe_panel
    for key in ('pid','window','bounds','scale','profile','display_id','reduce_motion','icc','os'):
        check(t.meta[key]==control.meta[key],'positive control differs '+key)
    check(t.meta['anchor']==control.meta['anchor'] and t.meta['label']==control.meta['label'],
          'negative probe lacks matching AX control')
    x,y,w,h = t.meta['anchor']
    u,v = t.meta['events'][1]['point']
    check(not (x<=u<x+w and y<=v<y+h),'negative point inside control')
    panel,_,_ = observe_panel(control)
    changes = [int(delta(t.before,f).sum()) for f in t.idle+t.enter+t.leave]
    return dict(center_panel=panel['bounds'],peak_change_px=max(changes),
                frames_changed=sum(n>0 for n in changes),total_frames=len(changes))


def measure(t, out, side, negative):
    anchor = anchor_slice(t)
    visible = delta(t.before,t.held)
    hot = int(visible[anchor].sum())
    visible[anchor] = False
    residual = delta(t.before,t.leave[-1])
    idle = np.zeros_like(visible)
    for frame in t.idle:
        idle |= delta(frame,t.before)
    bounds = box(visible)
    for phase,frame in [('before',t.before),('shown',t.held),('after',t.leave[-1])]:
        Image.fromarray(frame).save(out/f'{side}-{phase}.png')
    for phase,mask in [('change',visible),('idle',idle),('residual',residual)]:
        Image.fromarray(mask.astype('uint8')*255).save(out/f'{side}-{phase}.png')
    limits = []
    if not (t.meta['label'] or t.meta.get('selector')):
        limits.append('coordinate-only anchor')
    if not negative and (not hot or not bounds):
        limits.append('no independent button and overlay response')
    if residual.any() or idle.any():
        limits.append('unresolved residual or idle variation')
    if bounds and (0 in bounds[:2] or bounds[2]==visible.shape[1] or bounds[3]==visible.shape[0]):
        limits.append('change reaches capture edge')
    return dict(input=t.meta['events'],anchor=t.meta['anchor'],anchor_delta_px=hot,
                outside_anchor_px=int(visible.sum()),change_bounds=bounds,
                change_relative_to_control=relative(t,bounds),idle_px=int(idle.sum()),
                residual_px=int(residual.sum()),limits=limits)


def inspect(case, key, roots, dest, expected=None):
    dest.mkdir()
    record = {'status':'UNVERIFIED','type':case['expected'],'blocks':[]}
    first = None
    for index,side in enumerate(['alma','preview']):
        if not case['anchors'][index]:
            record[side] = {'unpaired':True}
            continue
        try:
            name = key+'-'+side
            folders = [p/name for p in roots if (p/name/'trace.json').is_file()]
            check(len(folders)==1,'missing or ambiguous recording '+name)
            t = read_trace(folders[0],case,index,expected)
            negative = case['expected']=='absent'
            row = measure(t,dest,side,negative)
            record[side] = row
            if negative and case.get('move'):
                trial = key.rsplit('-',1)[1]
                center = folders[0].parent/f'search-{trial}-{side}'
                check(center.resolve()!=folders[0].resolve(),'self control')
                row['absence'] = inspect_absence(t,read_trace(center,SPEC['cases']['search'],index,expected))
                if row['absence']['frames_changed']:
                    row['limits'].append('negative phase changed, inspect unmodified frames')
            record['blocks'].extend(side+': '+s for s in row['limits'])
            if first is not None:
                for field in ['bounds','scale','display_id','profile','icc','os','reduce_motion']:
                    check(first.meta[field]==t.meta[field],'environment changed '+field)
                for phase,a,b in [('idle',first.before,t.before),('shown',first.held,t.held)]:
                    diff = delta(a,b)
                    Image.fromarray(diff.astype('uint8')*255).save(dest/f'{phase}-diff.png')
                    record[phase+'_raw_diff_px'] = int(diff.sum())
            first = t
        except (OSError,ValueError,KeyError,TypeError,IndexError) as e:
            record['blocks'].append(str(e))
    if record['blocks']:
        record['status'] = 'BLOCKED'
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sources',type=Path,nargs='+')
    parser.add_argument('--out',type=Path,required=True)
    parser.add_argument('--cases',required=True)
    parser.add_argument('--repeat',type=int,default=1,choices=range(1,21))
    parser.add_argument('--release',type=Path,help='Verified signed Preview executable used to capture these inputs')
    args = parser.parse_args()
    import hashlib
    expected = hashlib.sha256(args.release.read_bytes()).hexdigest() if args.release else None
    args.out.mkdir(parents=True,exist_ok=False)
    rows = {}
    for name in args.cases.split(','):
        for i in range(args.repeat):
            k = f'{name}-{i}'
            row = inspect(SPEC['cases'][name],k,args.sources,args.out/k,expected)
            rows[k] = row
            print(k,row['status'],row['blocks'])
    (args.out/'report.json').write_text(json.dumps(rows,indent=2,ensure_ascii=False))
    return 2 if any(r['blocks'] for r in rows.values()) else 3


if __name__=='__main__':
    raise SystemExit(main())
