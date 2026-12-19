#!/usr/bin/env python3
"""Unit tests for scripts/strings/build_checkout_strings.py and launch_string_edits.py."""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_checkout_strings as b  # noqa: E402
import launch_string_edits as lse  # noqa: E402


class TestLocaleMapping(unittest.TestCase):
    def test_locales_cover_all_26_non_english_native_targets(self):
        self.assertEqual(len(b.EXISTING_LOCALES), 9)
        self.assertEqual(len(b.TARGET_LOCALES), 17)
        self.assertEqual(len(b.LOCALES), 26)
        self.assertEqual(len(set(b.LOCALES)), 26)
        for loc in ('es-419', 'pt-PT', 'ru', 'tr', 'pl', 'nl', 'vi', 'id', 'uk', 'sv', 'da', 'nb', 'fi', 'th', 'cs', 'ar', 'he'):
            self.assertIn(loc, b.LOCALES)
        for legacy in ('iw', 'no', 'in', 'en'):
            self.assertNotIn(legacy, b.LOCALES)

    def test_xtb_paths_from_text_resolves_he_to_iw_and_nb_to_no(self):
        grd_text = '''
        <translations>
          <file path="resources/generated_resources_de.xtb" lang="de" />
          <file path="resources/generated_resources_es-419.xtb" lang="es-419" />
          <file path="resources/generated_resources_pt-PT.xtb" lang="pt-PT" />
          <file path="resources/generated_resources_iw.xtb" lang="he" />
          <file path="resources/generated_resources_no.xtb" lang="no" />
        </translations>
        '''
        paths = b.xtb_paths_from_text('chrome/app/generated_resources.grd', grd_text, ['de', 'es-419', 'pt-PT', 'he', 'nb'])
        self.assertEqual(paths, {
            'de': 'chrome/app/resources/generated_resources_de.xtb',
            'es-419': 'chrome/app/resources/generated_resources_es-419.xtb',
            'pt-PT': 'chrome/app/resources/generated_resources_pt-PT.xtb',
            'he': 'chrome/app/resources/generated_resources_iw.xtb',
            'nb': 'chrome/app/resources/generated_resources_no.xtb',
        })

    def test_xtb_suffixes_for_legacy_codes(self):
        self.assertEqual(b.xtb_suffixes_for('he'), ['he', 'iw'])
        self.assertEqual(b.xtb_suffixes_for('nb'), ['nb', 'no'])
        self.assertEqual(b.xtb_suffixes_for('ar'), ['ar'])


class TestGrdParsingFixes(unittest.TestCase):
    def test_inner_handles_gt_inside_desc_attribute(self):
        el = '<message name="IDS_CHROMIUM_SHORCUT_DESCRIPTION" desc="\'Save and Share\' -> \'Create Shortcut\'">\n  Aux Shortcut\n</message>'
        self.assertEqual(b.inner(el).strip(), 'Aux Shortcut')
        updated = b.replace_inner(el, '\n  New Shortcut\n')
        self.assertIn("desc=\"'Save and Share' -> 'Create Shortcut'\"", updated)
        self.assertEqual(b.inner(updated).strip(), 'New Shortcut')

    def test_elements_matches_message_with_gt_in_desc(self):
        doc = '''<messages>
          <message desc="Menu -> Item" name="IDS_FOO">Hello Chromium</message>
          <message name="IDS_BAR" desc="A -> B">Goodbye Chromium</message>
        </messages>'''
        self.assertEqual(len(b.elements(doc, 'IDS_FOO')), 1)
        self.assertEqual(b.inner(b.elements(doc, 'IDS_FOO')[0]), 'Hello Chromium')
        self.assertEqual(len(b.elements(doc, 'IDS_BAR')), 1)
        self.assertEqual(b.inner(b.elements(doc, 'IDS_BAR')[0]), 'Goodbye Chromium')

    def test_google_branded_respects_else_branch(self):
        doc = '''
        <if expr="_google_chrome">
          <message name="IDS_ONE">Google Chrome</message>
        <else>
          <message name="IDS_TWO">Chromium</message>
        </else>
        </if>
        <if expr="not _google_chrome">
          <message name="IDS_THREE">Chromium Only</message>
        <else>
          <message name="IDS_FOUR">Chrome Only</message>
        </else>
        </if>
        '''
        self.assertTrue(b.google_branded(doc, '<message name="IDS_ONE">Google Chrome</message>'))
        self.assertFalse(b.google_branded(doc, '<message name="IDS_TWO">Chromium</message>'))
        self.assertFalse(b.google_branded(doc, '<message name="IDS_THREE">Chromium Only</message>'))
        self.assertTrue(b.google_branded(doc, '<message name="IDS_FOUR">Chrome Only</message>'))

    def test_google_branded_handles_identical_dual_branch_messages(self):
        doc = '''
        <if expr="_google_chrome">
          <message name="IDS_SAME">Aux won't save</message>
        </if>
        <if expr="not _google_chrome">
          <message name="IDS_SAME">Aux won't save</message>
        </if>
        '''
        matches = b.element_matches(doc, 'IDS_SAME')
        self.assertEqual(len(matches), 2)
        self.assertTrue(b.google_branded(doc, matches[0].group(0), matches[0].start()))
        self.assertFalse(b.google_branded(doc, matches[1].group(0), matches[1].start()))


class TestMechanicalSwapAndGrammar(unittest.TestCase):
    def test_finnish_inflections(self):
        en = 'Open Chromium settings'
        self.assertEqual(b.translate_mechanically('fi', ['swap'], en, 'Avaa Chromiumin asetukset'), 'Avaa Auxin asetukset')
        self.assertEqual(b.translate_mechanically('fi', ['swap'], en, 'Kirjaudu Chromiumiin'), 'Kirjaudu Auxiin')
        self.assertEqual(b.translate_mechanically('fi', ['swap'], en, 'Tallennettu Chromiumissa'), 'Tallennettu Auxissa')
        self.assertEqual(b.translate_mechanically('fi', ['swap'], en, 'Käytä Chromiumilla'), 'Käytä Auxilla')
        self.assertEqual(b.translate_mechanically('fi', ['swap'], en, 'Poistu Chromiumista'), 'Poistu Auxista')

    def test_czech_declensions(self):
        en = 'Open in Chromium'
        self.assertEqual(b.translate_mechanically('cs', ['swap'], en, 'Otevřít v Chromiu'), 'Otevřít v Auxu')
        self.assertEqual(b.translate_mechanically('cs', ['swap'], en, 'Synchronizace s Chromiem'), 'Synchronizace s Auxem')

    def test_turkish_consonant_assimilation(self):
        en = 'Sign in to Chromium'
        self.assertEqual(b.translate_mechanically('tr', ['swap'], en, "Chromium'da oturum açın"), "Aux'ta oturum açın")
        self.assertEqual(b.translate_mechanically('tr', ['swap'], en, "Chromium'dan kaldır"), "Aux'tan kaldır")
        self.assertEqual(b.translate_mechanically('tr', ['swap'], en, "Chromium'daki sekmeler"), "Aux'taki sekmeler")
        self.assertEqual(b.translate_mechanically('tr', ['swap'], en, "Chromium'u yeniden başlat"), "Aux'u yeniden başlat")

    def test_russian_o_to_ob_before_aux(self):
        en = 'About Chromium'
        self.assertEqual(b.translate_mechanically('ru', ['swap'], en, 'О Chromium'), 'Об Aux')
        self.assertEqual(b.translate_mechanically('ru', ['swap'], en, 'О &amp;Chromium'), 'Об &amp;Aux')
        self.assertEqual(b.translate_mechanically('ru', ['swap'], en, 'Сведения о Chromium'), 'Сведения об Aux')

    def test_ukrainian_u_to_v_euphony(self):
        en = 'Sign in to Chromium'
        self.assertEqual(b.translate_mechanically('uk', ['swap'], en, 'Увійдіть у Chromium'), 'Увійдіть в Aux')
        self.assertEqual(b.translate_mechanically('uk', ['swap'], en, 'У Chromium збережено'), 'В Aux збережено')

    def test_scandinavian_genitives(self):
        en = "Chromium's settings"
        self.assertEqual(b.translate_mechanically('sv', ['swap'], en, 'Chromiums inställningar'), 'Aux inställningar')
        self.assertEqual(b.translate_mechanically('da', ['swap'], en, 'Chromiums indstillinger'), "Aux' indstillinger")
        self.assertEqual(b.translate_mechanically('nb', ['swap'], en, 'Chromiums innstillinger'), "Aux' innstillinger")

    def test_proper_chromevox_and_broken_accelerator_rejected(self):
        self.assertIsNone(b.translate_mechanically('de', ['swap'], 'ChromeVox uses Chromium', 'ChromeVox nutzt Chromium'))
        self.assertIsNone(b.translate_mechanically('ru', ['swap'], 'Open Chromium', 'Открыть Chr&amp;omium'))

    def test_ph_chrome_names_and_chrome_urls_are_protected(self):
        en_ph = 'Role: Chrome tip. <ph name="CHROME_TIP">$1<ex>Tip</ex></ph>'
        es_ph = 'Rol: Sugerencia de Chrome. <ph name="CHROME_TIP" />'
        self.assertEqual(b.translate_mechanically('es-419', ['swap'], en_ph, es_ph), 'Rol: Sugerencia de Aux. <ph name="CHROME_TIP" />')
        en_url = 'For Chromium developers. Visit chrome://chrome-urls now.'
        es_url = 'Para desarrolladores de Chromium. Ve a chrome://chrome-urls ahora.'
        self.assertEqual(b.translate_mechanically('es-419', ['swap'], en_url, es_url), 'Para desarrolladores de Aux. Ve a chrome://chrome-urls ahora.')

    def test_icu_plural_relaxed_count(self):
        en = '{COUNT, plural, =1 {Relaunch Chromium (1 tab)} other {Relaunch Chromium (# tabs)}}'
        ru = '{COUNT, plural, one {Перезапустить Chromium (# вкладка)} few {Перезапустить Chromium (# вкладки)} many {Перезапустить Chromium (# вкладок)} other {Перезапустить Chromium (# вкладки)}}'
        out = b.translate_mechanically('ru', ['swap'], en, ru)
        self.assertIsNotNone(out)
        self.assertEqual(out.count('Aux'), 4)
        self.assertNotIn('Chromium', out)


class TestValidationChecks(unittest.TestCase):
    def test_icu_plural_and_branding_validation(self):
        en = '{COUNT, plural, =1 {1 unread} other {# unread}}'
        good = '{COUNT, plural, one {# непрочитанное} few {# непрочитанных} many {# непрочитанных} other {# непрочитанных}}'
        self.assertEqual(b.translation_problems(en, good), [])
        bad_kw = b.translation_problems(en, '{COUNT, множественное, other{# непрочитанных}}')
        self.assertTrue(any('invalid ICU message type' in p for p in bad_kw))
        bad_var = b.translation_problems(en, '{N, plural, other{# непрочитанных}}')
        self.assertTrue(any('ICU variable name changed' in p for p in bad_var))
        bad_brand = b.translation_problems('Open in Aux', 'Открыть в Chrome')
        self.assertTrue(any('Chrome/Chromium' in p for p in bad_brand))

    def test_engine_messages_may_name_chromium_but_not_chrome(self):
        en = '<ph name="SERVICES">$1<ex>Netflix</ex></ph>. Switch back for any site in Site Controls.'
        tr = '<ph name="SERVICES"/>. Vous pouvez revenir à {} dans les commandes de chaque site.'
        self.assertEqual(b.translation_problems(en, tr.format('Chromium'), 'IDS_AUX_WEBKIT_DETAILS'), [])
        self.assertTrue(b.translation_problems(en, tr.format('Chrome'), 'IDS_AUX_WEBKIT_DETAILS'))
        self.assertTrue(b.translation_problems(en, tr.format('Chromium'), 'IDS_AUX_WEBKIT_HIDE'))
        self.assertTrue(b.translation_problems(en, tr.format('Chromium')))

    def test_manual_lookup_supports_bare_name_fallback(self):
        done = {'IDS_FOO@111': 'exact', 'IDS_BAR': 'bare'}
        self.assertEqual(b.manual_lookup(done, 'IDS_FOO@111'), 'exact')
        self.assertEqual(b.manual_lookup(done, 'IDS_BAR@222'), 'bare')
        self.assertIsNone(b.manual_lookup(done, 'IDS_BAZ@333'))

    def test_validate_fails_when_a_requested_translation_is_missing(self):
        requests = {'IDS_AUX_A@1': {'english': 'Open', 'missing': ['fr', 'de']}}
        done = {'fr': {'IDS_AUX_A@1': 'Ouvrir'}, 'de': {}}
        args = mock.Mock(locales=['fr', 'de'])
        with mock.patch.object(b.Path, 'read_text', return_value=b.json.dumps(requests)), \
             mock.patch.object(b, 'load_manual_translations', side_effect=done.get), \
             mock.patch('builtins.print') as printed:
            self.assertEqual(b.validate(args), 1)
        self.assertIn(mock.call('de IDS_AUX_A@1: no translation'), printed.call_args_list)
        done['de']['IDS_AUX_A@1'] = 'Öffnen'
        with mock.patch.object(b.Path, 'read_text', return_value=b.json.dumps(requests)), \
             mock.patch.object(b, 'load_manual_translations', side_effect=done.get), mock.patch('builtins.print'):
            self.assertEqual(b.validate(args), 0)


class TestApplyPlan(unittest.TestCase):
    def test_edits_apply_in_order_with_exact_counts(self):
        files = {'chrome/app/a.grd': 'one Chromium two Chromium', 'chrome/app/b.xtb': '<x></translationbundle>'}
        edits = [
            {'path': 'chrome/app/a.grd', 'find': 'Chromium', 'replace': 'Aux', 'count': 2},
            {'path': 'chrome/app/a.grd', 'find': 'one Aux', 'replace': 'One Aux', 'count': 1},
            {'path': 'chrome/app/c.grdp', 'create': '<grit-part />\n'},
        ]
        with mock.patch.object(b, 'read', side_effect=files.get):
            self.assertEqual(b.plan(edits), {'chrome/app/a.grd': 'One Aux two Aux', 'chrome/app/c.grdp': '<grit-part />\n'})

    def test_count_mismatch_and_bad_targets_stop_before_writing(self):
        files = {'chrome/app/a.grd': 'Chromium Chromium'}
        bad = [
            [{'path': 'chrome/app/a.grd', 'find': 'Chromium', 'replace': 'Aux', 'count': 1}],
            [{'path': 'chrome/app/missing.grd', 'find': 'x', 'replace': 'y', 'count': 1}],
            [{'path': 'chrome/app/a.grd', 'create': 'again'}],
            [{'path': 'third_party/devtools-frontend/src/front_end/a.ts', 'find': 'x', 'replace': 'y', 'count': 1}],
        ]
        with mock.patch.object(b, 'read', side_effect=files.get):
            for edits in bad:
                with self.subTest(edits=edits), self.assertRaises(SystemExit):
                    b.plan(edits)


class TestLaunchStringEdits(unittest.TestCase):
    def test_resolves_xtb_paths_for_he_and_nb(self):
        grdp = '<grit-part><message name="IDS_AUX_SAMPLE" desc="test">Sample</message></grit-part>'
        fake_paths = {
            'he': 'chrome/app/resources/generated_resources_iw.xtb',
            'nb': 'chrome/app/resources/generated_resources_no.xtb',
            'ar': 'chrome/app/resources/generated_resources_ar.xtb',
        }
        with mock.patch.object(b, 'read', side_effect=lambda rel: grdp if rel == b.AUX_GRDP else ''), \
             mock.patch.object(b, 'xtb_paths', return_value=fake_paths), \
             mock.patch.object(b, 'message_id', return_value='1234567890'):
            edits = lse.build_edits({'IDS_AUX_SAMPLE': {'he': 'דוגמה', 'nb': 'Eksempel', 'ar': 'مثال'}})
        by_path = {e['path']: e for e in edits}
        self.assertIn('chrome/app/resources/generated_resources_iw.xtb', by_path)
        self.assertIn('chrome/app/resources/generated_resources_no.xtb', by_path)
        self.assertIn('chrome/app/resources/generated_resources_ar.xtb', by_path)


if __name__ == '__main__':
    unittest.main()
