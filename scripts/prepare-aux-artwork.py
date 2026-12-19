"""Derive the arch mark's variants and rasters from assets/brand/arch-mark.svg without cropping, tracing or
reshaping its paths. Needs Pillow, Node.js and Chrome for Testing (scripts/lib/screenshot.mjs).

    python3 scripts/prepare-aux-artwork.py [--preview <new png>]
"""
from pathlib import Path
import argparse
import hashlib
import json
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
BRAND = ROOT / 'assets/brand'
parser = argparse.ArgumentParser()
parser.add_argument('--preview', type=Path, help='also write a light and dark preview of the mark and icon here')
args = parser.parse_args()
source = BRAND / 'arch-mark.svg'
svg = source.read_bytes()
xml = ET.fromstring(svg)
ns = {'svg': 'http://www.w3.org/2000/svg'}
paths = xml.findall('.//svg:path', ns)
if xml.attrib.get('viewBox') != '0 0 1024 1024' or len(paths) != 2:
    raise ValueError('Expected the 1024px two-path arch mark')
if xml.find('svg:g', ns).attrib.get('transform') != 'scale(12.8)':
    raise ValueError('Canonical mark transform changed')
(BRAND / 'aux-mark-white.svg').write_bytes(svg)
(BRAND / 'aux-mark-current.svg').write_bytes(svg.replace(b'fill="#fff"', b'fill="currentColor"'))
(BRAND / 'aux-mark-dark.svg').write_bytes(svg.replace(b'fill="#fff"', b'fill="#0a0a0a"'))
with tempfile.TemporaryDirectory(prefix='aux-mark-render-') as temporary:
    temporary = Path(temporary)
    image = temporary / 'mark.png'
    document = temporary / 'mark.html'
    document.write_bytes(b'<!doctype html><style>html,body{margin:0;width:1024px;height:1024px;overflow:hidden;background:transparent}svg{display:block}</style>' + svg)
    subprocess.run(['node', ROOT / 'scripts/lib/screenshot.mjs', document.as_uri(), image, '1024', '1024',
                    '--transparent'], check=True)
    mark = Image.open(image).convert('RGBA')
    if mark.size != (1024, 1024) or mark.getpixel((0, 0))[3] != 0:
        raise ValueError('Canonical SVG raster must preserve its transparent 1024px canvas')
    mark.save(BRAND / 'aux-mark-white.png')
    mark.resize((16, 16), Image.Resampling.LANCZOS).save(BRAND / 'MenuBarIcon.png')
    mark.resize((32, 32), Image.Resampling.LANCZOS).save(BRAND / 'MenuBarIcon@2x.png')
    if args.preview:
        # scripts/make-app-icons.py renders the icon master; the preview only shows it beside the mark.
        icon = Image.open(BRAND / 'aux-icon-1024.png').convert('RGBA')
        preview = Image.new('RGB', (1200, 760), '#f4f4f6')
        draw = ImageDraw.Draw(preview)
        draw.rectangle((600, 0, 1200, 760), fill='#202124')
        dark = Image.new('RGBA', mark.size, '#0a0a0a')
        dark.putalpha(mark.getchannel('A'))
        for left, foreground in [(0, dark), (600, mark)]:
            scaled = foreground.resize((400, 400), Image.Resampling.LANCZOS)
            preview.paste(scaled, (left + 100, 0), scaled)
            for size, x in [(16, 70), (32, 120), (64, 200), (128, 320)]:
                scaled = icon.resize((size, size), Image.Resampling.LANCZOS)
                preview.paste(scaled, (left + x, 440), scaled)
        preview.save(args.preview)
print(json.dumps({'sourceSha256': hashlib.sha256(svg).hexdigest(), 'viewBox': xml.attrib['viewBox'],
                  'pathCount': len(paths), 'groupTransform': 'scale(12.8)',
                  'rasterSize': [1024, 1024], 'alphaBounds': mark.getchannel('A').getbbox(),
                  'appIconCanvas': '#171717', 'shapeTreatment': 'unchanged SVG raster; no crop or contour fitting'}))
