#!/usr/bin/env python3
"""Check and extend Aux's Chromium strings and their translations against the pinned upstream.

Inputs live in scripts/strings/data/ (its README has the rest):
  part-a.json              English rewording decisions for upstream messages
  translations/<l>.json    translations a person wrote, keyed by name@grit_id, in .xtb inner form

Every command that reads Chromium takes --source, a Chromium checkout or clone that has the Git objects of the
revision pinned in chromium/base.json. Upstream text comes from those objects and Aux's text from the same objects
with chromium/tree applied in a temporary folder; no working tree is read or changed.

Commands:
  build     regenerate translation-requests.json, translations/<l>.json and summary.json from the pinned upstream
            and the delta, check every shipped translation, and write count-checked edits for decisions and
            translations the delta does not carry yet (--edits)
  check     fail if any Aux-changed desktop message lacks a launch-locale translation
  validate  check that every translation translation-requests.json asks for exists and is sound (placeholders, XML,
            ICU); offline
  apply     apply count-checked edit files to chromium/tree, rewriting its overlays, patches and manifest digests
"""
import argparse
from functools import cache
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from chromium_view import ChromiumView, replay  # noqa: E402
from stage import stage  # noqa: E402

DATA = REPO / 'scripts/strings/data'
EXISTING_LOCALES = ['es', 'fr', 'de', 'pt-BR', 'it', 'ja', 'ko', 'zh-CN', 'zh-TW']
TARGET_LOCALES = [
    'es-419', 'pt-PT',
    'ru', 'tr', 'pl', 'nl',
    'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs',
    'ar', 'he',
]
LOCALES = EXISTING_LOCALES + TARGET_LOCALES

# Chromium .grd lang attributes vs canonical BCP 47 locale tags, and .xtb filename suffixes.
GRD_LANG = {'nb': 'no'}
XTB_SUFFIX = {'he': 'iw', 'nb': 'no'}

AUX_GRDP = 'chrome/app/aux_strings.grdp'
AUX_LIBRARY_GRD = 'chrome/app/aux_library_strings.grd'
ANDROID_ONLY_GRDS = frozenset({
    'components/browser_ui/strings/android/browser_ui_strings.grd',
    'components/permissions/android/permissions_android_strings.grd',
    'components/webapps/browser/android/android_webapps_strings.grd',
})

# Attribute-aware <message> matchers so `>` inside desc="..." (e.g. `'Save and Share' -> 'Create Shortcut'`) never truncates.
_ATTR_CHUNK = r'(?:[^>"\']|"[^"]*"|\'[^\']*\')'
OPEN_MESSAGE_TAG = re.compile(rf'^<message\b{_ATTR_CHUNK}*>', re.S)
MESSAGE_RE = rf'<message\b{_ATTR_CHUNK}*?\bname\s*=\s*"{{}}"{_ATTR_CHUNK}*>.*?</message>'
NAME_RE = rf'<message\b{_ATTR_CHUNK}*?\bname\s*=\s*"(IDS_[A-Z0-9_]+)"'
TRANSLATION_RE = re.compile(r'<translation id="(\d+)"((?: [a-z_]+="[^"]*")*)>(.*?)</translation>', re.S)

# Product names that stay: proper names of Google services, ChromeVox, and legal credits.
PROPER = re.compile(
    r'Chrome Web ?Store|Chrome Root (?:Store|Program)|Chrome ?OS|Chrome Apps?\b|Chrome Enterprise|'
    r'Chrome Dino|Chrome for Testing|Chrome Browser Cloud|ChromeVox|Chromium Authors|Chromium open source',
    re.I,
)
# Also kept: placeholder tags (<ph name="..."/>), internal/help URLs, the linked word "Chromium", and translator examples.
PROTECTED = re.compile(
    PROPER.pattern + r'|<ph\b[^>]*>|chrome://[a-z0-9._/-]+|https?://[^\s"&<>]+|>Chromium<|<ex>.*?</ex>',
    re.I | re.S,
)
TOKEN = re.compile(r'(?<![A-Za-z])(?:Google Chrome|ChromiumOS|Chromium|Chrome)(?![A-Za-z])')
# Aux messages about the page engine, whose translations may name the default engine, Chromium, where the English
# leaves it implicit ("Switch back" -> "switch back to Chromium"). Chrome itself stays a leak there.
ENGINE_MESSAGES = frozenset({'IDS_AUX_WEBKIT_DETAILS'})
LEFTOVER_CHROME_RE = re.compile(r'Chrom(?:e|ium|u|ia|iu)', re.I)
ICU_PLURAL_RE = re.compile(r'^\s*\{([A-Za-z0-9_]+)\s*,\s*(plural|select|selectordinal)\s*,', re.S)

# Pre-swap inflected stem rules for languages that decline/inflect Chrome/Chromium directly.
# Longest suffixes first so e.g. `Chromeen` matches before `Chromen` and `Chromessa` before `Chromea`.
INFLECTED_SWAPS = {
    'fi': [
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)ssa|Chromiumissa)(?![A-Za-z])'), 'Auxissa'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)sta|Chromiumista)(?![A-Za-z])'), 'Auxista'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)lla|Chromiumilla)(?![A-Za-z])'), 'Auxilla'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)lle|Chromiumille)(?![A-Za-z])'), 'Auxille'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)lta|Chromiumilta)(?![A-Za-z])'), 'Auxilta'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)ksi|Chromiumiksi)(?![A-Za-z])'), 'Auxiksi'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)tta|Chromiumitta)(?![A-Za-z])'), 'Auxitta'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)en|Chromiumiin)(?![A-Za-z])'), 'Auxiin'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)si|Chromiumisi)(?![A-Za-z])'), 'Auxisi'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)n|Chromiumin)(?![A-Za-z])'), 'Auxin'),
        (re.compile(r'(?<![A-Za-z])(?:(?:Google Chrome|Chrome)a|Chromiumia)(?![A-Za-z])'), 'Auxia'),
    ],
    'cs': [
        (re.compile(r'(?<![A-Za-z])Chromiem(?![A-Za-z])'), 'Auxem'),
        (re.compile(r'(?<![A-Za-z])(?:Chromiu|Chromu|Chromia)(?![A-Za-z])'), 'Auxu'),
    ],
    'sv': [
        (re.compile(r'(?<![A-Za-z])(?:Google Chrome|Chromium|Chrome)s(?![A-Za-z])'), 'Aux'),
    ],
    'da': [
        (re.compile(r'(?<![A-Za-z])(?:Google Chrome|Chromium|Chrome)s(?![A-Za-z])'), "Aux'"),
    ],
    'nb': [
        (re.compile(r'(?<![A-Za-z])(?:Google Chrome|Chromium|Chrome)s(?![A-Za-z])'), "Aux'"),
    ],
}

KO_PARTICLES = [('을', '를'), ('은', '는'), ('과', '와'), ('으로', '로'), ('이나', '나'), ('이라는', '라는'), ('이(?=[\\s.,)!?]|$)', '가')]
FR_ELISION = [(r'\b([Dd])e Aux\b', r"\1'Aux"), (r'\b([Dd])u Aux\b', r"\1'Aux"), (r'\b([Qq])ue Aux\b', r"\1u'Aux"),
              (r'\b([Ll])e Aux\b', r"\1'Aux"), (r'\b([Nn])e Aux\b', r"\1'Aux")]


VIEW = None


def open_view(source, tree=REPO / 'chromium/tree'):
    global VIEW
    VIEW = ChromiumView(source, tree)
    return VIEW


@cache
def _grit_modules():
    sys.path.insert(0, str(VIEW.grit))
    from grit import grd_reader
    from grit.node import message as grit_message
    return grd_reader, grit_message


def read(rel):
    """Aux's text of a Chromium file: the pinned blob with chromium/tree applied."""
    return VIEW.read(rel)


def upstream(rel):
    """Upstream text of a Chromium file at the pinned revision."""
    return VIEW.upstream(rel)


@cache
def upstream_message_files():
    """Message name -> the upstream string files that define it."""
    index = {}
    for rel in sorted(f for f in VIEW.upstream_files if f.endswith(('.grd', '.grdp'))):
        for name in set(re.findall(NAME_RE, upstream(rel))):
            index.setdefault(name, set()).add(rel)
    return index


@cache
def grd_of():
    """Maps every .grd/.grdp to the .grd that owns it."""
    owners = {}
    for grd in sorted(f for f in VIEW.files if f.endswith('.grd') and '<translations>' in (read(f) or '')):
        stack = [grd]
        while stack:
            rel = stack.pop()
            owners[rel] = grd
            for part in re.findall(r'<part file="([^"]+)"', read(rel) or ''):
                stack.append(os.path.normpath(os.path.join(os.path.dirname(rel), part)))
    return owners


def grd_lang_for(lang):
    """Maps our canonical locale tag to the `lang="..."` attribute used inside Chromium `.grd` files."""
    return GRD_LANG.get(lang, lang)


def xtb_suffixes_for(lang):
    """Returns candidate `.xtb` filename suffixes for a canonical locale (e.g. `he` -> `['he', 'iw']`)."""
    return sorted({lang, XTB_SUFFIX.get(lang, lang), GRD_LANG.get(lang, lang)})


def xtb_paths_from_text(grd, text, locales=None):
    """Parses `<file path="...xtb" lang="..." />` mappings from `.grd` text for the given canonical locales."""
    files = dict((lang, path) for path, lang in re.findall(r'<file\s+path="([^"]+\.xtb)"\s+lang="([^"]+)"', text or ''))
    out = {}
    for lang in (locales or LOCALES):
        rel = files.get(grd_lang_for(lang)) or files.get(lang)
        if rel:
            out[lang] = os.path.normpath(os.path.join(os.path.dirname(grd), rel))
    return out


@cache
def xtb_paths(grd):
    return xtb_paths_from_text(grd, read(grd), tuple(LOCALES))


def _translations(text):
    entries = {}
    for tid, attrs, body in TRANSLATION_RE.findall(text or ''):
        entries.setdefault(tid, []).append((attrs, body))
    return entries


@cache
def xtb(rel):
    """Translations by message ID as Aux ships them."""
    return _translations(read(rel))


@cache
def upstream_xtb(rel):
    return _translations(upstream(rel))


def message_id(element):
    grd_reader, grit_message = _grit_modules()
    grd = ('<?xml version="1.0" encoding="UTF-8"?><grit latest_public_release="0" current_release="1">'
           f'<release seq="1"><messages fallback_to_english="true">{element}</messages></release></grit>')
    root = grd_reader.Parse(io.StringIO(grd), dir='.', defines={}, debug=False)
    node = next(n for n in root.ActiveDescendants() if isinstance(n, grit_message.MessageNode))
    if node.attrs.get('translateable') == 'false':
        return None
    return node.GetCliques()[0].GetMessage().GetId()


def elements(text, name):
    return re.findall(MESSAGE_RE.format(re.escape(name)), text or '', re.S)


def element_matches(text, name):
    return list(re.finditer(MESSAGE_RE.format(re.escape(name)), text or '', re.S))


def inner(element):
    m = OPEN_MESSAGE_TAG.match(element)
    if not m:
        raise ValueError(f'malformed <message> tag: {element[:80]!r}')
    return element[m.end():element.rindex('</message>')]


def replace_inner(element, new_body):
    m = OPEN_MESSAGE_TAG.match(element)
    if not m:
        raise ValueError(f'malformed <message> tag: {element[:80]!r}')
    return element[:m.end()] + new_body + element[element.rindex('</message>'):]


def _sub_outside_protected(pattern, replacement, text):
    spans = [m.span() for m in PROTECTED.finditer(text)]
    count = 0

    def sub(m):
        nonlocal count
        if any(a <= m.start() < b for a, b in spans):
            return m.group(0)
        count += 1
        return replacement(m) if callable(replacement) else replacement

    return pattern.sub(sub, text), count


def swap_product(text):
    """Replaces Chrome/Chromium product names outside protected proper names. Returns (text, count)."""
    return _sub_outside_protected(TOKEN, lambda m: 'AuxOS' if m.group(0) == 'ChromiumOS' else 'Aux', text)


def swap_product_for_lang(lang, text):
    """Language-aware product-name swap: applies inflected stem rules first, then generic token swap."""
    total = 0
    for pattern, repl in INFLECTED_SWAPS.get(lang, ()):
        text, n = _sub_outside_protected(pattern, repl, text)
        total += n
    text, n = swap_product(text)
    return text, total + n


def fix_grammar(lang, text):
    if lang == 'ko':
        for old, new in KO_PARTICLES:
            text = re.sub('Aux' + old, 'Aux' + new, text)
    elif lang == 'fr':
        for old, new in FR_ELISION:
            text = re.sub(old, new, text)
    elif lang == 'tr':
        # Turkish consonant assimilation after voiceless /ks/ in Aux: Aux'da -> Aux'ta, Aux'dan -> Aux'tan, Aux'daki -> Aux'taki.
        text = re.sub(r"(Aux['’])d(a|an|aki)\b", r"\1t\2", text)
    elif lang == 'uk':
        # Ukrainian у/в euphony before vowel A in Aux (except immediately after в/ф).
        text = re.sub(r'(?<![вфВФ]\s)\bу Aux\b', 'в Aux', text)
        text = re.sub(r'\bУ Aux\b', 'В Aux', text)
    elif lang == 'ru':
        # Russian о -> об before vowel A in Aux (e.g. "О Chromium" -> "Об Aux", "О &amp;Chromium" -> "Об &amp;Aux").
        text = re.sub(r'(?<![А-Яа-яЁёA-Za-z])([Оо])(\s+(?:&amp;)?Aux\b)', r'\1б\2', text)
    return text


def apply_ops(text, ops):
    """Applies decision ops to an English inner text."""
    for op in ops:
        if op == 'swap':
            text = swap_product(text)[0]
        else:
            old, new = op[:2]
            if old not in text:
                raise ValueError(f'{old!r} not in message')
            text = text.replace(old, new)
    return text


def norm(text):
    """Message text without translator examples, which do not reach the message ID."""
    return None if text is None else re.sub(r'<ex>.*?</ex>', '', text, flags=re.S)


def safe_apply(text, ops):
    try:
        return apply_ops(text, ops)
    except ValueError:
        return None


def translate_mechanically(lang, ops, english_before, translation):
    """Mirrors ops onto an upstream translation, or returns None when a person must translate."""
    for op in ops:
        if op == 'swap':
            en_clean = norm(english_before)
            if PROPER.search(en_clean) or 'Gemini' in en_clean:
                return None
            en_swapped, n_en = swap_product(english_before)
            new, n_tr = swap_product_for_lang(lang, translation)
            is_plural = bool(ICU_PLURAL_RE.match(english_before))
            if n_en == 0 or n_tr == 0:
                return None
            if n_tr != n_en and not (is_plural and n_tr >= n_en):
                return None
            # Reject if any unprotected Chrome/Chromium/inflected stem survived (e.g. broken accelerator Chr&amp;omium).
            if LEFTOVER_CHROME_RE.search(PROTECTED.sub('', new)):
                return None
            translation, english_before = fix_grammar(lang, new), en_swapped
        elif len(op) == 3:  # [old, new, "en"]: an English-only fix such as "a Aux" -> "an Aux"
            english_before = english_before.replace(op[0], op[1])
        else:
            old, new = op
            if translation.count(old) != 1:
                return None
            translation, english_before = translation.replace(old, new), english_before.replace(old, new)
    return translation


def google_branded(text, element, pos=None):
    """True when the element only builds for Google Chrome branding (respecting <else> inside <if>)."""
    offset = text.index(element) if pos is None else pos
    stack = []
    for tag in re.finditer(r'<if\s+expr="([^"]*)">|<else\s*/?>|</if>', text[:offset]):
        tok = tag.group(0)
        if tok == '</if>':
            if stack:
                stack.pop()
        elif tok.startswith('<else'):
            if stack:
                expr, in_else = stack[-1]
                stack[-1] = (expr, not in_else)
        else:
            stack.append((tag.group(1), False))
    for expr, in_else in stack:
        is_gc = bool(re.search(r'(?<!not )\b_google_chrome\b', expr) and 'not _google_chrome' not in expr)
        is_not_gc = 'not _google_chrome' in expr
        if (is_gc and not in_else) or (is_not_gc and in_else):
            return True
    return False


@cache
def load_manual_translations(lang):
    """Hand translations for one locale from translations/<lang>.json."""
    path = DATA / f'translations/{lang}.json'
    return json.loads(path.read_text()) if path.exists() else {}


def manual_lookup(done, key):
    """Looks up a manual translation by exact key (`name@grit_id` or `name`), falling back to bare `name`."""
    if key in done:
        return done[key]
    if '@' in key:
        bare = key.split('@', 1)[0]
        if bare in done:
            return done[bare]
    return None


def desktop_string_files():
    """Desktop .grd/.grdp files that Aux's delta adds or changes, with the translating .grd that owns each."""
    owners = grd_of()
    files = [rel for rel in sorted(VIEW.files) if VIEW.changed(rel) and rel.endswith(('.grd', '.grdp'))
             and 'google_chrome' not in rel and owners.get(rel) and owners[rel] not in ANDROID_ONLY_GRDS]
    return files, owners


def changed_messages():
    """(file, name, element) for every built desktop message whose text differs from upstream or is Aux's own."""
    files, _ = desktop_string_files()
    for rel in files:
        text, base = read(rel) or '', upstream(rel) or ''
        for name in sorted(set(re.findall(NAME_RE, text))):
            for match in element_matches(text, name):
                element = match.group(0)
                if not google_branded(text, element, match.start()) and element not in base:
                    yield rel, name, element


@cache
def all_xtbs(lang):
    suffixes = tuple(f'_{code}.xtb' for code in xtb_suffixes_for(lang))
    return sorted(f for f in VIEW.upstream_files if f.endswith(suffixes))


def translation_memory(lang, message_id):
    """An upstream translation of identical English text anywhere in Chromium."""
    for path in all_xtbs(lang):
        if refs := upstream_xtb(path).get(message_id):
            return refs[0][1]
    return None


def pending_decisions(decisions, problems):
    """English edits for part-a decisions the delta does not carry yet; reports decisions that drifted."""
    edits = []
    for name, decision in decisions['messages'].items():
        if 'skip' in decision:
            continue
        hits = 0
        for rel in sorted(f for f in upstream_message_files().get(name, ()) if 'google_chrome' not in f):
            base, current = upstream(rel), read(rel) or ''
            for match in element_matches(base, name):
                element = match.group(0)
                # A decision reads the message after the product-name sweep, so it may apply on top of `swap`.
                body = next((b for chain in (decision['ops'], ['swap', *decision['ops']])
                             if (b := safe_apply(inner(element), chain)) not in (None, inner(element))), None)
                if google_branded(base, element, match.start()) or body is None:
                    continue
                hits += 1
                final = replace_inner(element, body)
                if final in current:
                    continue
                if element not in current:
                    problems.append(f'{name} ({rel}): the delta has neither the upstream nor the decided text')
                    continue
                edit = {'path': rel, 'find': element, 'replace': final, 'count': current.count(element)}
                if edit not in edits:  # identical elements in two #if branches: one edit covers both
                    edits.append(edit)
        if not hits:
            problems.append(f'{name}: decision changes nothing at the pinned revision')
    return edits


def attribute(element, name):
    match = re.match(rf'<message\b{_ATTR_CHUNK}*?\b{name}\s*=\s*"([^"]*)"', element, re.S)
    return match.group(1) if match else None


def build(args):
    decisions = json.loads((DATA / 'part-a.json').read_text())
    manual = {lang: load_manual_translations(lang) for lang in LOCALES}
    problems = []
    english_edits = pending_decisions(decisions, problems)
    changed = set(changed_messages())
    for edit in english_edits:
        changed.add((edit['path'], re.search(NAME_RE, edit['replace']).group(1), edit['replace']))

    requests, additions, added, mechanical = {}, {}, {lang: 0 for lang in LOCALES}, 0
    hand = {lang: {} for lang in LOCALES}
    for rel, name, final in sorted(changed):
        grd = grd_of()[rel]
        new_id = message_id(final)
        if new_id is None:
            continue
        ops = decisions['messages'].get(name, {}).get('ops', [])
        old_element, chain = None, None
        candidates = [e for e in elements(upstream(rel), name) if message_id(e) is not None]
        for element in candidates:
            chain = next((c for c in (ops, ['swap', *ops], ['swap']) if c and norm(safe_apply(inner(element), c)) == norm(inner(final))), None)
            if chain:
                old_element = element
                break
        if not old_element and candidates:
            current = elements(read(rel), name)
            index = current.index(final) if final in current else 0
            old_element = candidates[min(index, len(candidates) - 1)]
        old_id = message_id(old_element) if old_element else None
        for lang, path in xtb_paths(grd).items():
            if new_id in upstream_xtb(path):
                continue
            added[lang] += 1
            shipped = xtb(path).get(new_id) or additions.get(path, {}).get(new_id)
            refs = upstream_xtb(path).get(old_id, []) if old_id else []
            derived = None
            if refs and chain:
                done = [(attrs, t) for attrs, body in refs if (t := translate_mechanically(lang, chain, inner(old_element), body))]
                derived = done if len(done) == len(refs) else None
            elif not old_element and not attribute(final, 'meaning') and (memory := translation_memory(lang, new_id)):
                derived = [('', memory)]
            if derived and shipped in (None, derived):
                mechanical += 1
                if shipped is None:
                    additions.setdefault(path, {})[new_id] = derived
                continue
            key = f'{name}@{new_id}'
            entry = requests.setdefault(key, {'grd': grd, 'english': inner(final).strip(),
                                              'upstream_english': inner(old_element).strip() if old_element else None,
                                              'desc': attribute(final, 'desc'), 'reference': {}, 'missing': []})
            entry['missing'].append(lang)
            if refs:
                entry['reference'][lang] = refs[0][1]
            # Only a translation keyed by this exact message ID can fill a gap: one keyed by name alone may
            # translate an earlier English text of the message.
            if shipped is None and key in manual[lang]:
                shipped = additions.setdefault(path, {})[new_id] = [('', manual[lang][key])]
            if shipped is None:
                problems.append(f'{key} [{lang}]: no translation')
                continue
            hand[lang][key] = shipped[0][1]
            for _, body in shipped:
                problems += [f'{key} [{lang}]: {p}' for p in translation_problems(inner(final), body, name)]

    xtb_edits = []
    for path, entries in sorted(additions.items()):
        lines = ''.join(f'<translation id="{tid}"{attrs}>{body}</translation>\n' for tid, variants in sorted(entries.items()) for attrs, body in variants)
        xtb_edits.append({'path': path, 'find': '</translationbundle>', 'replace': lines + '</translationbundle>', 'count': 1})
    if args.edits:
        args.edits.mkdir(parents=True, exist_ok=True)
        for file, edits in [('english.json', english_edits), ('xtb.json', xtb_edits)]:
            (args.edits / file).write_text(json.dumps(edits, ensure_ascii=False, indent=1) + '\n')
    for lang, entries in hand.items():
        (DATA / f'translations/{lang}.json').write_text(json.dumps(dict(sorted(entries.items())), ensure_ascii=False, indent=2) + '\n')
    (DATA / 'translation-requests.json').write_text(json.dumps(requests, ensure_ascii=False, indent=1, sort_keys=True) + '\n')
    messages = decisions['messages'].values()
    summary = {'pending_english_edits': len(english_edits), 'pending_xtb_files': len(xtb_edits),
               'reworded_messages': sum(1 for d in messages if 'skip' not in d), 'skipped_messages': sum(1 for d in messages if 'skip' in d),
               'changed_messages': len({(rel, name) for rel, name, _ in changed}),
               'aux_translations_per_locale': added, 'mechanical_translations': mechanical,
               'manual_translation_requests': len(requests),
               'manual_translations': sum(len(entry['missing']) for entry in requests.values())}
    (DATA / 'summary.json').write_text(json.dumps(summary, indent=1) + '\n')
    print(json.dumps(summary, indent=1))
    print('\n'.join(problems) or 'every shipped translation passes')
    return 1 if problems else 0


def check(args):
    """Every desktop message that differs from upstream (or is Aux-only) must have all target-locale translations."""
    target_locales = args.locales or LOCALES
    _, owners = desktop_string_files()
    missing, seen = [], set()
    for rel, name, element in changed_messages():
        grd = owners[rel]
        paths = xtb_paths_from_text(grd, read(grd), target_locales)
        for lang in target_locales:
            if lang not in paths and (grd, lang) not in seen:
                seen.add((grd, lang))
                missing.append(f'{grd}: missing <file ... lang="{grd_lang_for(lang)}" /> [{lang}]')
        new_id = message_id(element)
        # Skip untranslated messages and metadata-only edits whose grit message ID matches upstream.
        if new_id is None or any(message_id(old) == new_id for old in elements(upstream(rel), name)):
            continue
        missing += [f'{name} [{lang}] ({grd})' for lang, path in paths.items() if new_id not in xtb(path)]
    print('\n'.join(missing) or f'every Aux-changed desktop message has all {len(target_locales)} launch-locale translations')
    return 1 if missing else 0


PH = re.compile(r'<ph name="([A-Z0-9_]+)"')
CLDR_SELECTORS = frozenset({'zero', 'one', 'two', 'few', 'many', 'other'})


def parse_icu_plural(text):
    """Parses `{VAR, plural, sel{body} ...}` and returns (var_name, kind, branches_dict, errors) or None."""
    trimmed = text.strip()
    m = re.match(r'^\{([A-Za-z0-9_]+)\s*,\s*([^,\s{}]+)\s*,', trimmed)
    if not m:
        return None
    var_name, kind = m.group(1), m.group(2)
    errors = []
    if kind not in ('plural', 'select', 'selectordinal'):
        return var_name, kind, {}, [f'invalid ICU message type {kind!r} (expected "plural")']
    i = m.end()
    branches = {}
    n = len(trimmed)
    while i < n and trimmed[i].isspace():
        i += 1
    while i < n and trimmed[i] != '}':
        if trimmed.startswith('offset:', i):
            off = re.match(r'offset:\s*\d+', trimmed[i:])
            if not off:
                errors.append('malformed ICU offset')
                break
            i += off.end()
            while i < n and trimmed[i].isspace():
                i += 1
            continue
        sel_m = re.match(r'(=\d+|[A-Za-z_][A-Za-z0-9_]*)', trimmed[i:])
        if not sel_m:
            errors.append(f'unexpected ICU token near {trimmed[i:i+20]!r}')
            break
        sel = sel_m.group(1)
        if kind == 'plural' and not re.fullmatch(r'=\d+', sel) and sel not in CLDR_SELECTORS:
            errors.append(f'invalid ICU plural selector {sel!r}')
        i += len(sel)
        while i < n and trimmed[i].isspace():
            i += 1
        if i >= n or trimmed[i] != '{':
            errors.append(f'expected "{{" after ICU selector {sel!r}')
            break
        i += 1
        start = i
        depth = 1
        while i < n and depth > 0:
            if trimmed[i] == '{':
                depth += 1
            elif trimmed[i] == '}':
                depth -= 1
            if depth > 0:
                i += 1
        if depth != 0:
            errors.append(f'unclosed "{{" in ICU branch {sel!r}')
            break
        if sel in branches:
            errors.append(f'duplicate ICU selector {sel!r}')
        branches[sel] = trimmed[start:i]
        i += 1
        while i < n and trimmed[i].isspace():
            i += 1
    if i >= n or trimmed[i] != '}':
        errors.append('missing closing "}" for ICU plural block')
    elif i != n - 1:
        errors.append(f'trailing text after ICU plural block: {trimmed[i+1:]!r}')
    if kind == 'plural' and 'other' not in branches:
        errors.append('ICU plural missing required "other" branch')
    return var_name, kind, branches, errors


def translation_problems(english, translation, name=None):
    """Placeholders, XML well-formedness, ICU plural syntax, and branding leak checks for .xtb inner text of message `name`."""
    import xml.etree.ElementTree as ElementTree
    problems = []
    en_icu = parse_icu_plural(english)
    if en_icu:
        if set(PH.findall(english)) != set(PH.findall(translation)):
            problems.append(f'placeholder names differ: {sorted(set(PH.findall(english)))} != {sorted(set(PH.findall(translation)))}')
        tr_icu = parse_icu_plural(translation)
        if not tr_icu:
            problems.append('English is an ICU plural, but translation is not valid {VAR, plural, ...}')
        else:
            tr_var, _, tr_branches, icu_errors = tr_icu
            problems.extend(icu_errors)
            if tr_var != en_icu[0]:
                problems.append(f'ICU variable name changed: {en_icu[0]!r} != {tr_var!r}')
            en_other = en_icu[2].get('other', '')
            tr_other = tr_branches.get('other', '')
            if '#' in en_other and '#' not in tr_other and f'{{{en_icu[0]}}}' not in tr_other:
                problems.append('ICU "other" branch missing "#" count placeholder')
    else:
        if sorted(PH.findall(english)) != sorted(PH.findall(translation)):
            problems.append(f'placeholders {sorted(PH.findall(english))} != {sorted(PH.findall(translation))}')
    if re.search(r'<ph name="[A-Z0-9_]+">', translation):
        problems.append('placeholders must be empty elements: <ph name="NAME" />')
    try:
        ElementTree.fromstring(f'<t>{translation}</t>')
    except ElementTree.ParseError as error:
        problems.append(f'not well-formed: {error}')
    if not translation.strip():
        problems.append('empty')
    # Branding leak: if English (outside <ex>/<ph>) does not mention Chrome/Chromium, translation must not reintroduce it.
    en_plain = re.sub(r'<ex>.*?</ex>|<ph[^>]*>.*?</ph>', '', english, flags=re.S)
    if not re.search(r'Chrom(?:e|ium)', en_plain, re.I):
        leak = PROTECTED.sub('', translation)
        if name in ENGINE_MESSAGES:
            leak = re.sub(r'(?<![A-Za-z])Chromium(?![A-Za-z])', '', leak)
        if TOKEN.search(leak):
            problems.append('contains unreplaced Chrome/Chromium where English uses Aux')
    return problems



def validate(args):
    """Hand translations against translation-requests.json: every one a request asks for must exist and be sound."""
    requests = json.loads((DATA / 'translation-requests.json').read_text())
    failures = 0
    for lang in args.locales or LOCALES:
        done = load_manual_translations(lang)
        for key, entry in sorted(requests.items()):
            if lang not in entry['missing']:
                continue
            text = manual_lookup(done, key)
            if text is None:
                print(f'{lang} {key}: no translation')
                failures += 1
                continue
            for problem in translation_problems(entry['english'], text, key.split('@', 1)[0]):
                print(f'{lang} {key}: {problem}')
                failures += 1
    print('ok' if not failures else f'{failures} problems')
    return 1 if failures else 0


def plan(edits):
    """New text per path after applying count-checked edits in order to Aux's current files."""
    texts = {}
    for edit in edits:
        path = replay.local_path(edit['path'])
        if path != edit['path']:
            raise SystemExit(f'{edit["path"]}: edits cover the Chromium repository only')
        if 'create' in edit:
            if read(path) is not None or path in texts:
                raise SystemExit(f'{path}: already exists')
            texts[path] = edit['create']
            continue
        text = texts[path] if path in texts else read(path)
        if text is None:
            raise SystemExit(f'{path}: not in the pinned tree or the delta')
        found = text.count(edit['find'])
        if found != edit['count']:
            raise SystemExit(f'{path}: expected {edit["count"]} matches, found {found}')
        texts[path] = text.replace(edit['find'], edit['replace'])
    return texts


def apply(args):
    texts = plan([edit for file in args.files for edit in json.loads(file.read_text())])
    changed = stage({path: text.encode('utf-8') for path, text in texts.items()}, VIEW.source, VIEW.tree)
    print(f'Applied {len(texts)} files to {VIEW.tree}; {len(changed)} changed')
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest='command', required=True)
    source = argparse.ArgumentParser(add_help=False)
    source.add_argument('--source', type=Path, required=True,
                        help='Chromium checkout or clone with the objects of the pinned revision')
    source.add_argument('--tree', type=Path, default=REPO / 'chromium/tree', help='Chromium delta (default: chromium/tree)')
    build_parser = commands.add_parser('build', parents=[source], help='regenerate the requests and check translations')
    build_parser.add_argument('--edits', type=Path, help='new folder for the pending english.json and xtb.json edits')
    check_parser = commands.add_parser('check', parents=[source], help='check launch-locale coverage')
    validate_parser = commands.add_parser('validate', help='check hand translations offline')
    for sub in (check_parser, validate_parser):
        sub.add_argument('locales', nargs='*', help='locales to check (default: all)')
    apply_parser = commands.add_parser('apply', parents=[source], help='apply edit files to chromium/tree')
    apply_parser.add_argument('files', nargs='+', type=Path)
    args = parser.parse_args()
    if args.command == 'validate':
        return validate(args)
    with open_view(args.source, args.tree):
        return {'build': build, 'check': check, 'apply': apply}[args.command](args)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'Strings failed. {error}')
