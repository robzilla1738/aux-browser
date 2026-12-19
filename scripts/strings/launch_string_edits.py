#!/usr/bin/env python3
"""Turn a hand-translation file for IDS_AUX_* messages into count-checked .xtb appends.

    launch_string_edits.py --source <chromium> <translations.json> <edits.json> [--grd chrome/app/aux_library_strings.grd]

The translations file maps each message name to `{locale: xtb_inner_xml}` for any subset (or all) of
`build_checkout_strings.LOCALES`. Message IDs come from grit, from the message as `aux_strings.grdp`
(or `aux_library_strings.grd` for `IDS_AUX_LIBRARY_*`) has it in chromium/tree. Target `.xtb` paths are
resolved from the owning `.grd` so `he` writes `_iw.xtb` (or `aux_library/he.xtb`) and `nb` writes `_no.xtb`
(or `aux_library/no.xtb`). `build_checkout_strings.py apply` writes the emitted edits into chromium/tree.
"""
import argparse
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_checkout_strings as strings  # noqa: E402


def build_edits(translations, grd=None):
    grdp = strings.read(strings.AUX_GRDP) or ''
    lib_grd = strings.read(strings.AUX_LIBRARY_GRD) or ''
    generated_paths = strings.xtb_paths('chrome/app/generated_resources.grd')
    library_paths = strings.xtb_paths(strings.AUX_LIBRARY_GRD) if lib_grd else {}

    appends = {}
    for name, texts in sorted(translations.items()):
        if grd == strings.AUX_LIBRARY_GRD or (grd is None and name.startswith('IDS_AUX_LIBRARY_')):
            source_text = lib_grd
            paths = library_paths
        else:
            source_text = grdp
            paths = generated_paths
        found = strings.elements(source_text, name)
        if len(found) != 1:
            raise SystemExit(f'{name}: expected 1 message element, found {len(found)}')
        message_id = strings.message_id(found[0])
        for locale in strings.LOCALES:
            if locale not in texts:
                continue
            if locale not in paths:
                raise SystemExit(f'{name}: no .xtb path declared for locale {locale!r}')
            appends.setdefault(paths[locale], []).append(f'<translation id="{message_id}">{texts[locale]}</translation>')

    return [
        {'path': path, 'find': '</translationbundle>', 'replace': '\n'.join(lines) + '\n</translationbundle>', 'count': 1}
        for path, lines in sorted(appends.items())
    ]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--source', type=Path, required=True,
                        help='Chromium checkout or clone with the objects of the pinned revision')
    parser.add_argument('--tree', type=Path, default=strings.REPO / 'chromium/tree', help='Chromium delta (default: chromium/tree)')
    parser.add_argument('translations', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--grd', default=None, help='override owning .grd (default: auto-detect IDS_AUX_LIBRARY_* vs aux_strings.grdp)')
    args = parser.parse_args(argv)
    translations = json.loads(args.translations.read_text())
    with strings.open_view(args.source, args.tree):
        edits = build_edits(translations, grd=args.grd)
    args.output.write_text(json.dumps(edits, ensure_ascii=False, indent=1) + '\n')
    print(json.dumps({'messages': len(translations), 'xtb_files': len(edits)}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
