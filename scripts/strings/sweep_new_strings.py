#!/usr/bin/env python3
"""Brand upstream strings that a newer Chromium pin added to the already-swept string files.

  sweep_new_strings.py --source <chromium> --previous <earlier pinned commit> [--edits <folder>]

Run it after moving chromium/tree to a new pin. A message is swept when it still names Chrome/Chromium outside the
builder's protected names, is not Google-branded, is not a part-a `skip`, and did not exist at the earlier pin
(messages that did were reviewed then, and the ones still naming the product stay that way on purpose). English
uses the builder's `swap`; translations are derived mechanically with its rules, or reported as English
fallbacks. `--edits` writes english.json and xtb.json for `build_checkout_strings.py apply`.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_checkout_strings as b  # noqa: E402


def names_product(element):
    return b.swap_product(b.inner(element))[1] > 0


def relaxed(lang, element, body):
    """Plural forms (fr/pt-BR/ru/uk/pl/cs/ar/he) or repetition (ko) name the product more often than English."""
    english = b.norm(b.inner(element))
    if b.PROPER.search(english) or 'Gemini' in english:
        return None
    swapped, count = b.swap_product_for_lang(lang, body)
    if count < b.swap_product(english)[1] or count == 0:
        return None
    if b.LEFTOVER_CHROME_RE.search(b.PROTECTED.sub('', swapped)):
        return None
    return b.fix_grammar(lang, swapped)


def previous_names(previous, rel):
    """Message names a string file had at the earlier pinned commit."""
    try:
        text = b.replay.git(b.VIEW.source, 'show', f'{previous}:{rel}').decode('utf-8')
    except subprocess.CalledProcessError:
        return set()
    return set(re.findall(b.NAME_RE, text))


def sweep(previous):
    decisions = json.loads((b.DATA / 'part-a.json').read_text())
    skipped = {n for n, d in decisions['messages'].items() if 'skip' in d}
    report = {'english': [], 'translated': 0, 'fallback': []}
    english_edits, xtb_adds = [], {}
    for rel in decisions['swept_files']:
        text = b.read(rel)
        known = previous_names(previous, rel)
        for name in sorted(set(re.findall(b.NAME_RE, text)) - known):
            # Google's contextual tasks (Search in the side panel) stay as upstream names them.
            if name in skipped or 'CONTEXTUAL_TASKS' in name:
                continue
            for element in b.elements(text, name):
                if not names_product(element) or b.google_branded(text, element):
                    continue
                final = b.replace_inner(element, b.swap_product(b.inner(element))[0])
                if final == element:
                    continue
                english_edits.append({'path': rel, 'find': element, 'replace': final, 'count': text.count(element)})
                report['english'].append(f'{rel}:{name}')
                grd = b.grd_of().get(rel)
                old_id, new_id = b.message_id(element), b.message_id(final)
                if new_id is None or grd is None:
                    continue
                for lang, path in b.xtb_paths(grd).items():
                    if new_id in b.xtb(path) or new_id in xtb_adds.get(path, {}):
                        continue
                    refs = b.xtb(path).get(old_id, [])
                    done = [(attrs, t) for attrs, body in refs
                            if (t := b.translate_mechanically(lang, ['swap'], b.inner(element), body)
                                or relaxed(lang, element, body))]
                    if refs and len(done) == len(refs):
                        xtb_adds.setdefault(path, {})[new_id] = done
                        report['translated'] += 1
                    else:
                        report['fallback'].append(f'{name}:{lang}')
    xtb_edits = [{'path': path, 'find': '</translationbundle>', 'count': 1,
                  'replace': ''.join(f'<translation id="{tid}"{attrs}>{body}</translation>\n'
                                     for tid, variants in sorted(entries.items()) for attrs, body in variants)
                  + '</translationbundle>'}
                 for path, entries in sorted(xtb_adds.items())]
    return english_edits, xtb_edits, report


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--source', type=Path, required=True,
                        help='Chromium checkout or clone with the objects of both pinned revisions')
    parser.add_argument('--tree', type=Path, default=b.REPO / 'chromium/tree', help='Chromium delta (default: chromium/tree)')
    parser.add_argument('--previous', required=True, help='the Chromium commit chromium/tree was pinned to before')
    parser.add_argument('--edits', type=Path, help='new folder for english.json and xtb.json')
    args = parser.parse_args()
    with b.open_view(args.source, args.tree):
        try:
            b.replay.git(b.VIEW.source, 'cat-file', '-e', args.previous + '^{commit}')
        except subprocess.CalledProcessError:
            raise SystemExit(f'{args.previous}: not a commit in {args.source}')
        english_edits, xtb_edits, report = sweep(args.previous)
    if args.edits:
        args.edits.mkdir(parents=True, exist_ok=True)
        for file, edits in [('english.json', english_edits), ('xtb.json', xtb_edits)]:
            (args.edits / file).write_text(json.dumps(edits, ensure_ascii=False, indent=1) + '\n')
    print(json.dumps({'english': len(report['english']), 'messages': report['english'],
                      'translated': report['translated'], 'fallback': report['fallback']}, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main())
