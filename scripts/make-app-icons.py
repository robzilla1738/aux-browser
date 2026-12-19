#!/usr/bin/env python3
"""Build Aux's app icons from assets/app-icons/render.html with Apple's Icon Composer tools.

    python3 scripts/make-app-icons.py --source <Chromium src with the pinned commits>

Each icon is a pearl or obsidian tile with the arch mark and an edge light. The default, Aurora on obsidian,
is AppIcon.icon, compiled to Assets.car and app.icns; every other one is the same file with its own picture,
rendered to the PNG the browser shows in the Dock and the preview Settings shows. The Chromium files are
written into chromium/tree by chromium/stage.py. The master, the ICNS and assets/brand/inventory.json follow
the default. Needs Xcode (ictool, actool), Node.js and Chrome for Testing (scripts/lib/screenshot.mjs).
"""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'chromium'))
from stage import stage  # noqa: E402

RENDER = ROOT / 'assets/app-icons/render.html'
SCREENSHOT = ROOT / 'scripts/lib/screenshot.mjs'
PREVIEWS = ROOT / 'apps/agent-extension/src/assets/app-icons'
MAC = 'chrome/app/theme/chromium/mac'
# Each edge light on the dark tile, then on the pearl one; Aurora dark is the default. In Settings' order;
# keep APP_ICONS in appearance-settings.js, kIcons in aux_app_icon_mac.mm and browser_resources.grd in step.
ICONS = [f'{edge}-{tile}' for edge in ('aurora', 'lagoon', 'violet', 'ember', 'chrome') for tile in ('dark', 'light')]
# The beta carries a BETA pill at the foot of every icon (render.html ?beta=1).
BETA = True


def screenshot(url, output, size):
    subprocess.run(['node', SCREENSHOT, url, output, str(size), str(size), '--transparent'], check=True)


def ictool():
    developer = subprocess.run(['xcode-select', '-p'], check=True, capture_output=True, text=True).stdout.strip()
    return Path(developer).parent / 'Applications/Icon Composer.app/Contents/Executables/ictool'


def write_icon(path, name):
    """One flat layer: the square picture Icon Composer masks is the whole icon, with no glass over it."""
    edge, tile = name.split('-')
    (path / 'Assets').mkdir(parents=True)
    screenshot(RENDER.as_uri() + f'?v={"obsidian" if tile == "dark" else "pearl"}&e={edge}&m=bleed'
               + ('&beta=1' if BETA else ''), path / 'Assets/tile.png', 1024)
    (path / 'icon.json').write_text(json.dumps({
        'groups': [{'layers': [{'glass': False, 'hidden': False, 'image-name': 'tile.png', 'name': 'tile'}],
                    'shadow': {'kind': 'neutral', 'opacity': 0.5}, 'specular': False,
                    'translucency': {'enabled': False, 'value': 0},
                    'position': {'scale': 1, 'translation-in-points': [0, 0]}}],
        'supported-platforms': {'squares': 'shared'}}, indent=2) + '\n')


def render(icon, output, size):
    """The icon on Apple's macOS grid: ictool draws the tile edge to edge, so it is
    drawn at 824/1024 of the canvas and centered, as Assets.car shows it in the Dock."""
    tile = round(size * 824 / 1024)
    with tempfile.TemporaryDirectory(prefix='aux-icon-') as work:
        work = Path(work)
        subprocess.run([ictool(), icon, '--export-image', '--output-file', work / 'tile.png', '--platform', 'macOS',
                        '--rendition', 'Default', '--width', str(tile), '--height', str(tile), '--scale', '1'],
                       check=True, stdout=subprocess.DEVNULL)
        inset = (size - tile) // 2
        (work / 'icon.html').write_text(
            f'<!doctype html><style>html,body{{margin:0;width:{size}px;height:{size}px;background:transparent}}'
            f'img{{position:absolute;left:{inset}px;top:{inset}px;width:{tile}px;height:{tile}px}}</style>'
            f'<img src="{(work / "tile.png").as_uri()}">')
        screenshot((work / 'icon.html').as_uri(), output, size)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--source', type=Path, required=True, help='Chromium src with the pinned Git objects')
    args = parser.parse_args()
    for stale in PREVIEWS.glob('*.png'):
        if stale.stem not in ICONS:
            stale.unlink()
    with tempfile.TemporaryDirectory(prefix='aux-icons-') as work:
        work = Path(work)
        mac = work / 'chromium' / MAC
        source = mac / 'AppIcon.icon'
        (mac / 'aux_icons').mkdir(parents=True)
        for name in ICONS:
            icon = source if name == ICONS[0] else work / f'{name}.icon'
            write_icon(icon, name)
            if name != ICONS[0]:
                render(icon, mac / f'aux_icons/{name}.png', 512)
            render(icon, PREVIEWS / f'{name}.png', 128)
        subprocess.run(['xcrun', 'actool', source, '--compile', work, '--platform', 'macosx',
                        '--minimum-deployment-target', '15.0', '--app-icon', 'AppIcon', '--include-all-app-icons',
                        '--output-partial-info-plist', work / 'partial.plist'], check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile(work / 'Assets.car', mac / 'Assets.car')
        render(source, ROOT / 'assets/brand/aux-icon-1024.png', 1024)
        subprocess.run(['node', ROOT / 'scripts/make-icon.mjs'], check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile(ROOT / 'assets/brand/Aux.icns', mac / 'app.icns')
        chromium = work / 'chromium'
        files = {path.relative_to(chromium).as_posix(): path.read_bytes()
                 for path in sorted(chromium.rglob('*')) if path.is_file()}
        changed = stage(files, args.source)
    subprocess.run(['node', ROOT / 'scripts/record-aux-brand.mjs'], check=True)
    print(f'Staged {len(changed)} Chromium files')


if __name__ == '__main__':
    main()
