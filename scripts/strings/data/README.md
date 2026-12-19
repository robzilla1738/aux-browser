# Chromium strings: rewording decisions and launch languages

Aux renames Chromium's product name in its strings, rewords some messages and adds its own `IDS_AUX_*` messages, all in 26 launch languages. The strings ship from [chromium/tree](../../../chromium/tree): the reworded `.grd`/`.grdp` messages and their `.xtb` translations are patches against the pinned upstream, and `chrome/app/aux_strings.grdp` and `chrome/app/aux_library_strings.grd` are Aux's own files. The tools in [scripts/strings](..) check that delta against the pinned upstream and extend it.

## Data

- `part-a.json`: per-message decisions for upstream messages. `swap` replaces the product name outside proper names; `[old, new]` replaces exact text; a third `"en"` element marks an English-only grammar fix. `skip` records why a Chrome string stays. `swept_files` lists the files whose product names were swept without a per-message decision.
- `translations/<locale>.json`: the translations a person wrote, keyed by `name@grit_id`, in `.xtb` inner form. `build` regenerates them from the delta; a new entry for a message the delta does not translate yet becomes an `.xtb` edit.
- `translation-requests.json`: every Aux-changed message that needs a person in some locale, with its English, the upstream English and the upstream reference translation. Upstream text and translations in it are Chromium's, under [Chromium's license](../../../chromium/licenses/chromium.txt).
- `summary.json`: counts from the last `build`.
- `daemon-<locale>.json` (in `translations/`): the daemon's handoff and notice tables, merged into the daemon source by `merge-daemon-translations.mjs`.
- `glossary.md`: terms and tone per locale.

## Commands

Every command except `validate` needs `--source`: any Chromium checkout or clone that has the objects of the revision in [chromium/base.json](../../../chromium/base.json), such as the dedicated checkout of [scripts/mac/build.py](../../mac/README.md). The tools read only those Git objects and project `chromium/tree` onto them in a temporary folder; they never touch the checkout's working tree.

```sh
src=~/chromium-aux/src
python3 -IB scripts/strings/build_checkout_strings.py check --source $src
python3 -IB scripts/strings/build_checkout_strings.py build --source $src --edits out/strings-edits
python3 -IB scripts/strings/build_checkout_strings.py validate
```

`check` fails when an Aux-changed desktop message lacks a translation in a launch locale. `validate` fails when a translation `translation-requests.json` asks for is missing from `translations/` or unsound, so it holds the coverage of the last `build` without a Chromium checkout. A translation of an engine message (`ENGINE_MESSAGES`, such as `IDS_AUX_WEBKIT_DETAILS`) may name Chromium, the default engine, where the English leaves it implicit; Chrome is still a leak there. `build` regenerates the data above, checks every shipped translation (placeholders, XML, ICU plurals, leftover product names) and writes `english.json` and `xtb.json` with the edits the delta does not carry yet: new part-a decisions, translations Chromium's own rules derive, and new entries in `translations/`.

To apply edits, run `apply` with the edit files in order, then verify the delta:

```sh
python3 -IB scripts/strings/build_checkout_strings.py apply --source $src out/strings-edits/english.json out/strings-edits/xtb.json
python3 -IB chromium/replay.py verify --source $src --scratch out/replay-check
```

`apply` checks each edit's match count, writes the results into the delta with [chromium/stage.py](../../../chromium/stage.py): Aux's own files under `tree/overlay`, a `git diff --binary --full-index` patch for each upstream file, and the manifest's digests.

- New `IDS_AUX_*` messages: add them to `aux_strings.grdp` (or `aux_library_strings.grd` for `IDS_AUX_LIBRARY_*`), write their translations as `{name: {locale: text}}`, and turn that file into `.xtb` edits with `launch_string_edits.py --source $src <translations.json> <edits.json>`.
- A newer Chromium pin: after moving the delta, `sweep_new_strings.py --source $src --previous <earlier commit> --edits <folder>` brands messages the new upstream added to the swept files. `resolve_xtb_conflicts.py` resolves `.xtb` conflicts when the move is done as a Git rebase or merge in a checkout.

## Tests

```sh
python3 -IB scripts/strings/test_build_checkout_strings.py
node --test scripts/strings/validate-translations.test.mjs
```

`pnpm test` and `pnpm run test:ci` (`scripts/check.mjs`) run these tests and `validate`, and run `check` against `AUX_CHROMIUM_SRC` when it names a Chromium src with the pinned commits. Without it they print that the coverage was not checked against the pinned upstream, as `chromium/replay.py verify` without `--source` checks only the delta.
