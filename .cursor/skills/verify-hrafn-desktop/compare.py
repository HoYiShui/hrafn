#!/usr/bin/env python3
"""Inspect event-relative samples and unaligned native RGBA pixels."""
import argparse
import hashlib
import json
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

SPEC = json.loads(Path(__file__).with_name('cases.json').read_text())


@dataclass
class Trace:
    meta: dict
    before: np.ndarray
    enter: list
    leave: list
    onset: list
    departure: list
    idle: list
    avatar: frozenset

    @property
    def held(self):
        return self.enter[-1]


def check(value, message):
    if not value:
        raise ValueError(message)


def avatar_slice(meta):
    x,y,w,h = SPEC['moving_avatar_px']
    x -= meta['roi'][0]
    y -= meta['roi'][1]
    return np.s_[max(y,0):max(y+h,0),max(x,0):max(x+w,0)]


def read_recording(folder, case, side, expected=None):
    meta = json.loads((folder/'trace.json').read_text())
    check(meta['bundle'] == ['com.yetone.alma','app.hrafn.desktop.tooltip'][side], 'wrong application')
    if side == 0:
        check((meta['sha256'],meta['version']) == (SPEC['reference_sha256'],SPEC['reference_version']), 'wrong reference build')
    else:
        check(meta['sha256'] == (expected or SPEC['original_sha256']), 'wrong Preview build')
    check(meta.get('survey') is False and not (folder.parent/'SURVEY').exists() and '/diagnostic/' not in meta['path'], 'diagnostic survey cannot establish parity')
    check(meta['scale'] == SPEC['scale'] and meta['bounds'][2:] == SPEC['window_pt'], 'window or scale changed')
    check(meta['stable_window'] and meta['roi'] == case['roi'] and meta['label'] == case['label'], 'window, label or ROI changed')
    selector = case.get('selectors',[None,None])[side]
    check(meta.get('selector') == selector, 'wrong AX selector')
    if not selector:
        check(meta['anchor'] == case['anchors'][side], 'anchor changed')
    if 'zone' in case:
        check(case['zone']==[0,case['zone'][1],*case['roi'][2:]],'unhandled zone')
        meta['zone'] = case['zone']
    events = meta['events']
    x,y,w,h = meta['anchor']
    dx,dy = case.get('move',[0,0])
    target = [x+w/2+dx,y+h/2+dy]
    if selector:
        check(w>0 and h>0 and meta.get('ax_center',target)==target, 'invalid AX center')
        if 'ax_center' in meta:
            target = [int(v*meta['scale']+0.5)/meta['scale'] for v in target]
        left,top,width,height=meta['roi']
        check(x<=target[0]<x+w and y<=target[1]<y+h and left<=target[0]*meta['scale']<left+width and top<=target[1]*meta['scale']<top+height, 'missed control or ROI')
    rest = case.get('rest',[100,557])
    plan = [('before','mouseMoved',rest,480),('enter','mouseMoved',target,920)]
    if 'next' in case:
        next_case = SPEC['cases'][case['next']]
        check(meta.get('next_selector')==next_case['selectors'][side], 'missing second AX selector')
        u,v,s,t = meta['next_anchor']
        point = [int(value*meta['scale']+0.5)/meta['scale'] for value in (u+s/2,v+t/2)]
        left,top,width,height = meta['roi']
        check(u<=point[0]<u+s and v<=point[1]<v+t and point!=target and
              left<=point[0]*meta['scale']<left+width and top<=point[1]*meta['scale']<top+height,
              'missed second AX control')
        plan.append(('switch','mouseMoved',point,540))
    plan.append(('leave','mouseMoved',rest,450))
    if case['expected']=='drag':
        start = [124,70]
        plan = [('before','mouseMoved',start,480),('press','leftMouseDown',start,200),
                ('drag','leftMouseDragged',target,920),('return','leftMouseDragged',start,450),
                ('release','leftMouseUp',start,450)]
    check(len(plan)==len(events),'wrong action count')
    for i,(event,(name,kind,point,_)) in enumerate(zip(events,plan)):
        check(event['index']==i and event['name']==name and event['event']==kind and event['point']==point and event['active']==meta['active'], 'input or focus mismatch')
        check(i==0 or event['ms']>events[i-1]['ms'], 'event order changed')
        if case['expected'] != 'drag':
            check(meta.get('input')=='foreground-move' and meta['active'], 'not an active foreground hover')
            check(event.get('cursor')==point and event.get('buttons')==0, 'cursor off target or button down')
            check(event.get('button_or_scroll_events')==0, 'button or scroll interference, or missing event monitor')
        else:
            check(meta['input']=='pid','unexpected gesture route')
        check(all(event.get(k) is True for k in ('received','exposed','exposed_after')), 'delivery or visibility not witnessed')
    groups = [[] for _ in plan]
    times = [[] for _ in plan]
    last,phase,profile = 0,0,None
    for i,s in enumerate(meta['samples']):
        k = s['index']
        check(k in range(len(plan)) and k>=phase and s['file']==f'{i:04d}.png', 'missing/reordered sample')
        phase = k
        lo,hi = s['start_ms'],s['end_ms']
        check(events[k]['ms']+lo >= last and 0 <= lo <= hi, 'invalid clock')
        last = events[k]['ms']+hi
        with Image.open(folder/s['file']) as im:
            check(im.format=='PNG' and list(im.size) == case['roi'][2:] and im.mode in ('RGB','RGBA'), 'invalid frame')
            icc = hashlib.sha256(im.info.get('icc_profile',b'')).hexdigest()
            check(profile in (None,icc), 'color space changed')
            profile = icc
            groups[k].append(np.array(im.convert('RGBA')))
        times[k].append((lo,hi))
    meta['icc'] = profile
    check(len(list(folder.glob('*.png')))==len(meta['samples']), 'unexpected sample count')
    for k,(_,_,_,ms) in enumerate(plan):
        check(len(times[k])>=3 and times[k][-1][1] >= ms-10, 'short or missing phase')
        if k+1 < len(plan):
            check(events[k+1]['ms'] >= events[k]['ms'] + times[k][-1][1], 'overlapping phases')
    return meta,groups,times


def read_trace(folder, case, side, expected=None):
    meta,groups,times = read_recording(folder,case,side,expected)
    check(len(groups)==3, 'multi-stage trajectory requires separate assertions')
    avatar = avatar_slice(meta)
    patches = frozenset(f[avatar].tobytes() for g in groups for f in g) if side==0 else frozenset()
    return Trace(meta,groups[0][-1],groups[1],groups[2],times[1],times[2],groups[0],patches)


def delta(a,b):
    return np.any(a != b, axis=2)


def box(mask):
    ys,xs = np.where(mask)
    if not len(xs):
        return None
    return [int(xs.min()),int(ys.min()),int(xs.max()+1),int(ys.max()+1)]


def relative(t, rect):
    if rect is None:
        return None
    x,y,w,h = t.meta['anchor']
    sx,sy = t.meta['roi'][:2]
    scale = t.meta['scale']
    return [sx+rect[0]-(x+w/2)*scale,sy+rect[1]-(y+h)*scale,rect[2]-rect[0],rect[3]-rect[1]]


def anchor_slice(t):
    x,y,w,h = t.meta['anchor']
    scale = t.meta['scale']
    left = round(x*scale)-t.meta['roi'][0]
    top = round(y*scale)-t.meta['roi'][1]
    return np.s_[top:top+round(h*scale),left:left+round(w*scale)]


def normalize_avatar(frame,ref,known):
    region = avatar_slice(ref.meta)
    if frame[region].tobytes() not in known:
        return frame
    image = frame.copy()
    image[region] = ref.before[region]
    return image


def transition(states, times, wanted):
    for i,s in enumerate(states):
        if s in wanted:
            return [times[i-1][0] if i else 0,times[i][1]]
    return None


def observe(t,ref,known):
    y = ref.meta['zone'][1]
    anchor = anchor_slice(t)
    base = normalize_avatar(t.before,ref,known)
    held = normalize_avatar(t.held,ref,known)
    idle_error = any(not np.array_equal(normalize_avatar(f,ref,known),base) for f in t.idle)
    visible = delta(base,held)
    hot = visible[anchor].copy()
    bbox = box(hot)
    if bbox:
        top,left = anchor[0].start,anchor[1].start
        bbox = [v+offset for v,offset in zip(bbox,(left,top,left,top))]
    visible[anchor] = False
    bounds = box(visible)
    signature = []
    def overlay(frame):
        pixels = frame.copy()
        pixels[anchor] = 0
        return pixels
    empty,full = overlay(base),overlay(held)
    def classify(frames):
        states = []
        for image in frames:
            frame = normalize_avatar(image,ref,known)
            content = overlay(frame)
            state = 0 if np.array_equal(content,empty) else 2 if np.array_equal(content,full) else 1
            states.append(state)
            signature.append(hashlib.sha256(frame.tobytes()).digest())
        return states
    enter,leave = classify(t.enter),classify(t.leave)
    after = normalize_avatar(t.leave[-1],ref,known)
    result = dict(hover_pixels=int(hot.sum()),hover_bounds=bbox,tip_pixels=int(visible.sum()),
                  tip_bounds=bounds,relative=relative(t,bounds),idle_error=idle_error,
                  onset_ms=transition(enter,t.onset,(1,2)),settled_ms=transition(enter,t.onset,(2,)),
                  exit_ms=transition(leave,t.departure,(0,1)),gone_ms=transition(leave,t.departure,(0,)),
                  entry_intermediate=enter.count(1),exit_intermediate=leave.count(1),
                  residual=int(delta(after,base).sum()),ever_visible=any(enter+leave),
                  interrupted=enter!=sorted(enter) or leave!=sorted(leave,reverse=True),
                  raw_residual=int(delta(t.leave[-1],t.before).sum()),
                  max_gap_ms=max(b[0]-a[0] for times in [t.onset,t.departure] for a,b in zip(times,times[1:])))
    return result,base,held,visible,signature


def compare(ref,sample,positive,out=None,calibration=frozenset()):
    known = calibration | ref.avatar
    a,base,held,area,sa = observe(ref,ref,known)
    b,other,shown,change,sb = observe(sample,ref,known)
    guards,defects,limits = [],[],[]
    for key in ('scale','display_id','profile','icc','os','reduce_motion','active','bounds'):
        if ref.meta[key] != sample.meta[key]:
            guards.append(key)
    endpoints = {name:int(delta(left,right).sum()) for name,left,right in (
        ('before',ref.before,sample.before),('shown',ref.held,sample.held),
        ('after',ref.leave[-1],sample.leave[-1]))}
    if any(endpoints.values()):
        limits.append('raw endpoint frames differ, inspect original pixels')
    if endpoints['before'] and not endpoints['shown'] and not endpoints['after']:
        guards.append('initial frames differ despite identical held and restored frames')
    if ref.meta['bundle'] != sample.meta['bundle']:
        stuck = (positive and not endpoints['before'] and not endpoints['shown'] and
                 not a['raw_residual'] and b['raw_residual'] and
                 all(np.array_equal(frame,sample.held) for frame in sample.leave[-3:]))
        if stuck:
            defects.append('not restored')
        elif a['raw_residual'] or b['raw_residual']:
            guards.append('unresolved raw restoration difference')
        events = ref.meta['events'] + sample.meta['events']
        if not all(event.get('exposed') and event.get('exposed_after') for event in events):
            guards.append('covered point or missing independent AX hit evidence')
        if not all(event.get('received') for event in events):
            guards.append('missing event receipt')
        if not ref.meta['active'] or not sample.meta['active']:
            guards.append('active hover requires two active-window recordings')
    if a['idle_error'] or a['residual'] or positive != bool(a['tip_pixels']) or (not positive and a['ever_visible']):
        guards.append('invalid reference cycle')
    if positive and (not a['hover_pixels'] or not a['entry_intermediate'] or not a['exit_intermediate'] or a['interrupted']):
        guards.append('reference motion or delivery missing')
    if positive and (not b['hover_pixels'] or b['hover_pixels']==sample.before[anchor_slice(sample)].shape[0]*sample.before[anchor_slice(sample)].shape[1]):
        guards.append('no local hover witness')
    y = ref.meta['zone'][1]
    idle = delta(base,other)
    idle[anchor_slice(ref)] = False
    idle[anchor_slice(sample)] = False
    raw = delta(held,shown) & (area|change)
    if idle.any() or b['idle_error']:
        defects.append('initial state or idle changed')
        if sample.meta['bundle'] != ref.meta['bundle']:
            guards.append('idle context differs or unstable')
    if raw.any():
        defects.append('rgba')
    if a['relative'] != b['relative']:
        defects.append('placement')
    if b['residual']:
        defects.append('not restored')
    if positive:
        if not b['tip_pixels']:
            defects.append('missing tooltip')
        if not np.array_equal(held[anchor_slice(ref)],shown[anchor_slice(sample)]):
            defects.append('hover state')
        for part in ('entry_intermediate','exit_intermediate'):
            if not b[part]:
                defects.append(part)
        if b['interrupted']:
            defects.append('motion or unexpected overlay')
        for part in ('onset_ms','settled_ms','exit_ms','gone_ms'):
            r,s = a[part],b[part]
            if not r or not s or max(r[0],s[0]) > min(r[1],s[1]):
                defects.append(part)
        if b['tip_bounds']:
            x,top,r,d = b['tip_bounds']
            if x==0 or top<=y or r==shown.shape[1] or d==shown.shape[0]:
                defects.append('component touches capture boundary')
        if sa!=sb:
            if ref.onset==sample.onset and ref.departure==sample.departure:
                defects.append('motion or unexpected overlay')
            else:
                limits.append('different intermediate frames and sample instants')
    else:
        if b['ever_visible']:
            defects.append('unexpected tooltip')
        if b['hover_pixels'] != a['hover_pixels'] or (not a['hover_pixels'] and any(not np.array_equal(img[anchor_slice(sample)],other[anchor_slice(sample)]) for img in sample.enter+sample.leave)):
            defects.append('unexpected button response')
    if out:
        out.mkdir(parents=True,exist_ok=False)
        for name,t in [('reference',ref),('target',sample)]:
            for phase,image in [('before',t.before),('shown',t.held),('after',t.leave[-1])]:
                Image.fromarray(image).save(out/f'{name}-{phase}.png')
        pixels = np.zeros_like(held); pixels[:,:,3] = 255
        pixels[raw] = (255,40,100,255)
        Image.fromarray(pixels).save(out/'diff.png')
        Image.fromarray(delta(ref.held,sample.held).astype('uint8')*255).save(out/'full-diff.png')
    observations = sorted(set(defects)) if guards else []
    if observations:
        limits.append('blocked comparison, differences cannot be attributed to the tooltip')
    states = {'raw_endpoint_diff_px':endpoints,'unconfirmed_signals':observations,
              'status':'BLOCKED' if guards else 'FAIL' if defects else 'UNVERIFIED' if limits else 'PASS',
              'reference':a,'target':b,'diff_pixels':int(raw.sum()),'different_base_pixels':int(idle.sum()),
              'blocks':guards,'failures':[] if guards else sorted(set(defects)),'uncertainty':limits}
    states['stable_visual'] = 'BLOCKED' if guards else 'FAIL' if raw.any() or idle.any() or a['relative']!=b['relative'] else 'UNVERIFIED' if any(endpoints.values()) else 'PASS'
    return states


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('reference',type=Path); parser.add_argument('candidate',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--release',type=Path,help='Current verified release. Default checks the original Preview.')
    options = parser.parse_args()
    options.out.mkdir(parents=True,exist_ok=False)
    sha = hashlib.sha256(options.release.read_bytes()).hexdigest() if options.release else SPEC['original_sha256']
    from gestures import evaluate
    rows = {}
    for name,case in SPEC['cases'].items():
        if case['expected'] in ('drag','transition'):
            rows.update(evaluate(name,options.reference,options.candidate,options.out,5,sha))
            continue
        if case['expected'] not in ('present','absent'):
            rows[name]={'status':'UNVERIFIED','reason':case['expected']}
            continue
        for i in range(5):
            key = f'{name}-{i}'
            try:
                ref = read_trace(options.reference/(key+'-alma'),case,0)
                sample = read_trace(options.candidate/(key+'-preview'),case,1,sha)
                row = compare(ref,sample,case['expected']=='present',options.out/key)
                if not case['label']:
                    row['blocks'].append('anchor lacks an independent AX match')
                    row['status']=row['stable_visual']='BLOCKED'
                elif case['expected']=='absent' and row['status']=='PASS':
                    for side,(folder,trace) in enumerate(((options.reference,ref),(options.candidate,sample))):
                        suffix = 'preview' if side else 'alma'
                        center = read_trace(folder/f'search-{i}-{suffix}',SPEC['cases']['search'],side,sha)
                        check(all(center.meta[k]==trace.meta[k] for k in ('pid','window','profile','display_id','bounds','icc','os','reduce_motion')),
                              'unrelated center control')
                        check(np.array_equal(center.before,trace.before),'different initial scenes')
                    if rows.get('search-'+str(i),{}).get('status')!='PASS':
                        row['status']=row['stable_visual']='UNVERIFIED'
                        row['uncertainty'].append('no paired successful positive control')
                rows[key] = row
            except FileNotFoundError as exc:
                missing = Path(exc.filename)
                status = 'UNVERIFIED' if missing.name=='trace.json' and not missing.parent.exists() else 'BLOCKED'
                rows[key] = dict(status=status,reason=str(exc))
            except (OSError,ValueError,KeyError,IndexError,TypeError) as exc:
                rows[key]={'status':'BLOCKED','reason':str(exc)}
    (options.out/'report.json').write_text(json.dumps(rows,indent=2,ensure_ascii=False))
    counts = Counter(r['status'] for r in rows.values())
    print(dict(counts))
    return 1 if counts['FAIL'] else 2 if counts['BLOCKED'] else 3 if counts['UNVERIFIED'] else 0


if __name__=='__main__':
    raise SystemExit(main())
