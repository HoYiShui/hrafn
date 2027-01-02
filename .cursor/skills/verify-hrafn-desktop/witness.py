#!/usr/bin/env python3
"""Find counterexamples in native recordings. This test cannot grant parity."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from compare import SPEC, anchor_slice, box, check, delta, read_trace


def connected_fill(shown, mask):
    same = mask[:,1:] & mask[:,:-1] & ~delta(shown[:,1:],shown[:,:-1])
    edges = np.diff(np.pad(same.astype('int8'),((0,0),(1,1))),axis=1)
    rows,starts = np.where(edges==1)
    ends = np.where(edges==-1)[1]
    check(len(starts),'no solid horizontal span')
    longest = ends-starts == (ends-starts).max()
    seeds = list(zip(rows[longest].tolist(),starts[longest].tolist()))
    y,x = seeds[0]
    color = shown[y,x]
    region = Image.fromarray((mask & np.all(shown==color,axis=2)).astype('uint8')).copy()
    ImageDraw.floodfill(region,(x,y),2)
    fill = np.asarray(region)==2
    check(all(fill[r,c] for r,c in seeds),'ambiguous disconnected spans')
    left,top,right,bottom = box(fill)
    check(0<left<right<mask.shape[1] and 0<top<bottom<mask.shape[0],'unbounded fill')
    check(fill.any(axis=0).sum()>1 and fill.any(axis=1).sum()>1,'degenerate fill')
    return color,fill


def observe_panel(t):
    before, shown, after = t.before, t.held, t.leave[-1]
    change = delta(before, shown)
    local = anchor_slice(t)
    check(change[local].any(), 'button hover response missing')
    clean = ~delta(before, after)
    for f in t.idle[-3:] + t.leave[-3:]:
        clean &= ~delta(before, f)
    for f in t.enter[-3:]:
        clean &= ~delta(shown, f)
    residual = delta(before,after)
    check(box(residual) != [0,0,change.shape[1],change.shape[0]], 'unresolved full-frame drift')
    color,fill = connected_fill(shown,clean & change)
    rect = box(fill)
    left, top, right, bottom = rect
    check(bottom > t.meta['zone'][1] and not fill[local].all(),'no overlay below control')
    check(clean[top:bottom,left:right].all(),'unstable pixels intersect panel')
    x, y, w, h = t.meta['anchor']
    sx, sy = t.meta['roi'][:2]
    scale = t.meta['scale']
    relative = [sx+(left+right)/2-(x+w/2)*scale, sy+top-(y+h)*scale, right-left, bottom-top]
    base, held = before[fill], shown[fill]
    def states(frames):
        return [0 if np.array_equal(f[fill], base) else 2 if np.array_equal(f[fill], held) else 1 for f in frames]
    enter, leave = states(t.enter), states(t.leave)
    check(enter[-3:] == [2]*3 and leave[-3:] == [0]*3, 'missing stable cycle')
    def interval(times, i):
        return [times[i-1][0] if i else 0, times[i][1]]
    return dict(rgba=color.tolist(), bounds=rect, center_dx_top_gap_width_height=relative,
                first_change_ms=interval(t.onset,next(i for i,s in enumerate(enter) if s)),
                settled_ms=interval(t.onset,1+max((i for i,s in enumerate(enter) if s!=2), default=-1)),
                gone_ms=interval(t.departure,1+max((i for i,s in enumerate(leave) if s!=0), default=-1)),
                entry_intermediates=enter.count(1), exit_intermediates=leave.count(1),
                max_gap_ms=max(b[0]-a[0] for times in (t.onset,t.departure) for a,b in zip(times,times[1:])),
                raw_restoration_error_px=int(delta(before,after).sum())), clean, fill


def compare_panels(ref, candidate, dest):
    dest.mkdir()
    for name,t in [('alma',ref), ('preview',candidate)]:
        for state,frame in [('before',t.before), ('shown',t.held), ('after',t.leave[-1])]:
            Image.fromarray(frame).save(dest/f'{name}-{state}.png')
    raw = delta(ref.held,candidate.held)
    Image.fromarray(raw.astype('uint8')*255).save(dest/'full-diff.png')
    for key in ('profile','icc','scale','os','display_id','reduce_motion','bounds','label','roi'):
        check(ref.meta[key] == candidate.meta[key], 'different '+key)
    check(ref.meta['label'], 'anchor not verified')
    a,ac,af = observe_panel(ref)
    b,bc,bf = observe_panel(candidate)
    common = ac & bc & ~delta(ref.before,candidate.before)
    certain = common & raw & (af | bf)
    Image.fromarray(certain.astype('uint8')*255).save(dest/'fill-diff.png')
    reasons = []
    if certain.any():
        reasons.append('different RGBA on a matching background')
    if a['center_dx_top_gap_width_height'] != b['center_dx_top_gap_width_height']:
        reasons.append('different dominant fill geometry relative to AX control')
    return dict(status='FAIL' if reasons else 'UNVERIFIED', failures=reasons, reference=a, target=b,
                full_frame_diff_px=int(raw.sum()), matched_fill_diff_px=int(certain.sum()),
                matched_fill_diff_bounds=box(certain), limitation='Rejection only. Raw frames retain all other changes. No animation verdict from frame counts.')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('source',type=Path)
    p.add_argument('out',type=Path)
    p.add_argument('--release',type=Path,help='Signed Preview executable')
    p.add_argument('--repeat',type=int,default=5,choices=range(1,21))
    available = [k for k,c in SPEC['cases'].items() if c['expected']=='present']
    p.add_argument('--cases',type=lambda s:s.split(','),default=available)
    args = p.parse_args()
    if not set(args.cases).issubset(available):
        p.error('fill witness supports only '+','.join(available))
    args.out.mkdir(parents=True,exist_ok=False)
    sha = None
    if args.release:
        import hashlib
        sha = hashlib.sha256(args.release.read_bytes()).hexdigest()
    rows = {}
    for name,case in SPEC['cases'].items():
        if name not in args.cases:
            continue
        for i in range(args.repeat):
            k = f'{name}-{i}'
            try:
                a = read_trace(args.source/(k+'-alma'),case,0)
                b = read_trace(args.source/(k+'-preview'),case,1,sha)
                rows[k] = compare_panels(a,b,args.out/k)
            except (OSError,ValueError,KeyError,IndexError,TypeError) as e:
                rows[k] = dict(status='BLOCKED',reason=str(e))
    (args.out/'report.json').write_text(json.dumps(rows,indent=2))
    for name,row in rows.items():
        print(name,row['status'],row.get('matched_fill_diff_px',row.get('reason')))
    return 1 if any(r['status']=='FAIL' for r in rows.values()) else 2 if any(r['status']=='BLOCKED' for r in rows.values()) else 3


if __name__ == '__main__':
    raise SystemExit(main())
