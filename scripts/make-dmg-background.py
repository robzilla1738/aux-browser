#!/usr/bin/env python3
"""Render the disk image window's background (assets/dmg/background.html) at 1× and 2×.

    python3 scripts/make-dmg-background.py      writes assets/dmg/background.png and background@2x.png

The page's surface and edge light are the app icon's (assets/app-icons/render.html ?m=backdrop), rendered first
beside a copy of the page. Pages are captured in the guarded headless shell (scripts/lib/screenshot.mjs).
scripts/release/package.py joins the two pictures into the multi-resolution TIFF Finder shows behind Aux.app and
Applications. Text and edges depend on the renderer and the Mac's fonts, so another Chrome or macOS release can
change pixels; the committed pictures are the ones Aux ships.
"""
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
SCREENSHOT = ROOT / 'scripts/lib/screenshot.mjs'
DMG = ROOT / 'assets/dmg'
# The picture in points: the 660×400 design and 160 more of its surface below (background.html says why).
PICTURE = (660, 560)


def screenshot(url, output, width, height, scale):
    subprocess.run(['node', SCREENSHOT, url, output, str(width), str(height), '--scale', str(scale), '--transparent'],
                   check=True)


def main():
    with tempfile.TemporaryDirectory(prefix='aux-dmg-page-') as page:
        page = Path(page)
        backdrop = (ROOT / 'assets/app-icons/render.html').as_uri() + '?v=pearl&e=aurora&m=backdrop'
        # The icon's surface and edge light at 2×: the 660×400 panel, and a 400×400 one for the top-left corner.
        # Both are 400 points tall, so the light is the same size in each and the surface matches the page's.
        for name, width in (('backdrop.png', 1320), ('corner.png', 800)):
            screenshot(f'{backdrop}&w={width}&h=800', page / name, width, 800, 1)
        shutil.copyfile(DMG / 'background.html', page / 'background.html')
        for scale, name in ((1, 'background.png'), (2, 'background@2x.png')):
            screenshot((page / 'background.html').as_uri(), DMG / name, *PICTURE, scale)
            print(f'assets/dmg/{name}')


if __name__ == '__main__':
    main()
