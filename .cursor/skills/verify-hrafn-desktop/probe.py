"""Account for every paired window capture. Diagnostics only, never a parity verdict."""
import argparse
import json
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

# Original window coordinates, in physical pixels. Always retain the entire delta too.
REGIONS = {
    'search': (160, 0, 800, 256), 'forward': (100, 0, 740, 256),
    'avatar': (247, 251, 281, 256), 'traffic': (31, 31, 153, 61),
    'input_border': (949, 1766, 951, 1817), 'attachment': (924, 1766, 1050, 1817),
}


def read_surface(folder, row, source):
    fmt = row['cg']
    stride = fmt['stride'] if source == 'cg' else row['sc_stride']
    raw = (folder / f"{row['name']}.{source}.raw").read_bytes()
    data = np.frombuffer(zlib.decompress(raw, -15), dtype=np.uint8)
    # Skip only non-pixel row alignment bytes. The original .raw includes padding.
    return data.reshape(fmt['height'], stride // 4, 4)[:, :fmt['width']].copy()


def measure(before, after, dest):
    changed = (before.view('<u4') != after.view('<u4'))[:, :, 0]
    Image.fromarray(changed).save(dest)
    result = {name: int(changed[y:b, x:r].sum()) for name, (x, y, r, b) in REGIONS.items()}
    result['full'] = int(changed.sum())
    result['alpha'] = int(np.count_nonzero(before[:, :, 3] != after[:, :, 3]))
    return result


def check_replay(folder, original):
    x, y, r, b = REGIONS['search']
    raw = original[y:b, x:r]
    converted = []
    png = []
    for i in range(4):
        with Image.open(folder / f'replay-{i}.png') as image:
            png.append(np.array(image.convert('RGBA'))[:, :, [2, 1, 0, 3]])
        buf = zlib.decompress((folder / f'replay-{i}.srgb').read_bytes(), -15)
        converted.append(np.frombuffer(buf, np.uint8).reshape(raw.shape))
    def counts(ref, frames):
        return [int(np.any(f != ref, axis=2).sum()) for f in frames]
    return dict(raw_to_png=counts(raw, png), png_repeat=counts(png[0], png),
                raw_to_srgb=counts(raw, converted), srgb_repeat=counts(converted[0], converted),
                alpha_range=[int(raw[:, :, 3].min()), int(raw[:, :, 3].max())])


def summarize(folder, out):
    records = json.loads((folder / 'diagnostic.json').read_text())
    phases = [('static', 10), ('outside', 4), ('rest1', 3), ('forward', 4), ('rest2', 3),
              ('search', 5), ('rest3', 4), ('toggle', 5), ('rest4', 4), ('paper-control', 5),
              ('rest5', 5), ('attachment', 5), ('leave', 5)]
    expected = [f'{name}-{i}' for name, count in phases for i in range(count)]
    if [row['name'] for row in records] != expected:
        raise ValueError('incomplete or different probe route')
    out.mkdir(exist_ok=False)
    base = {key: read_surface(folder, records[0], key) for key in ('cg', 'sc')}
    report = dict(scope='native capture diagnostics only', replay=check_replay(folder, base['cg']), samples={})
    for row in records:
        key = row['name']
        if not row['received'] or row['buttons_or_scroll'] or row['extra_moves']:
            raise ValueError(f'unexpected input at {key}')
        if row['cg']['bitmap'] != 8194 or row['sc_format'] != 'BGRA' or (row['cg']['width'], row['cg']['height']) != (3316, 1924):
            raise ValueError(f'unsupported format at {key}')
        frames = {src: read_surface(folder, row, src) for src in base}
        stats = {src: measure(base[src], frames[src], out / f'{key}.{src}.png') for src in base}
        stats['cross_raw'] = measure(frames['cg'], frames['sc'], out / f'{key}.cross.png')
        stats['offset_ms'] = (row['sc_pts'] - row['start']) * 1000
        report['samples'][key] = stats
    (out / 'report.json').write_text(json.dumps(report, indent=2))
    print(folder.name, len(records), report['replay'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('dest', type=Path)
    args = parser.parse_args()
    summarize(args.source, args.dest)
