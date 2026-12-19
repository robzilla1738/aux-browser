#!/usr/bin/env python3
"""Draw Aux's mark over Chromium's product logo and favicon (chrome://version, About).

Each image keeps the upstream canvas size so page layout is unchanged; the mark is drawn from
assets/brand/aux-mark-white.png, left-aligned in the wordmark slot. The images are written into
chromium/tree by chromium/stage.py. Needs Pillow.

    python3 scripts/prepare-product-logos.py --source <Chromium src with the pinned commits>
"""
import argparse
import io
from pathlib import Path
import sys

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'chromium'))
from replay import Delta  # noqa: E402
from stage import pinned, stage  # noqa: E402

MARK = Image.open(ROOT / 'assets/brand/aux-mark-white.png').convert('RGBA')
DARK, WHITE = (32, 33, 36), (255, 255, 255)


def mark(size, color):
    alpha = MARK.crop(MARK.getbbox()).resize((size, size), Image.LANCZOS).getchannel('A')
    tile = Image.new('RGBA', (size, size), color + (0,))
    tile.putalpha(alpha)
    return tile


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--source', type=Path, required=True, help='Chromium src with the pinned Git objects')
    args = parser.parse_args()
    pins = Delta(ROOT / 'chromium/tree').pins
    images = {}
    for scale, folder in ((1, 'default_100_percent'), (2, 'default_200_percent')):
        base = f'components/resources/{folder}/chromium/'
        images[base + 'favicon_product.png'] = mark(16 * scale, DARK)
        for name, color in (('product_logo.png', DARK), ('product_logo_white.png', WHITE)):
            canvas = Image.new('RGBA', (171 * scale, 32 * scale), (0, 0, 0, 0))
            canvas.alpha_composite(mark(32 * scale, color))
            images[base + name] = canvas
    files = {}
    for path, image in images.items():
        upstream = Image.open(io.BytesIO(pinned(args.source.resolve(), pins, path)[1]))
        if upstream.size != image.size:
            raise ValueError(f'{path} is {upstream.size} upstream, expected {image.size}')
        data = io.BytesIO()
        image.save(data, format='PNG', optimize=True)
        files[path] = data.getvalue()
    changed = stage(files, args.source)
    print(f'Drew {len(files)} product images; {len(changed)} changed')


if __name__ == '__main__':
    main()
