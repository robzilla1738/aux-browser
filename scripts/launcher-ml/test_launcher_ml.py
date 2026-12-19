"""Offline checks for the launcher router benchmark, dataset and catalog inputs. No ML packages needed."""
from collections import Counter
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build_dataset  # noqa: E402
import make_cases  # noqa: E402

LABELS = set(build_dataset.INTENT_LABELS)


def node(*args):
    return subprocess.check_output(['node', *args], cwd=HERE.parents[1], text=True)


class BenchmarkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(make_cases.CASES.read_text())
        cls.cases = cls.data['cases']

    def test_file_matches_generator(self):
        self.assertEqual(make_cases.CASES.read_text(), make_cases.render())

    def test_mix(self):
        self.assertEqual(self.data['total'], 600)
        self.assertEqual(Counter(case['intent'] for case in self.cases), {
            'navigate_local': 183, 'web_search': 110, 'ask_aux': 100,
            'command_or_setting': 87, 'ask_page_context': 60, 'recall': 60})
        self.assertEqual(Counter(case['expectedRoute'] for case in self.cases), {'none': 440, 'ask-aux': 130, 'ask-page': 30})
        for slice_name, count in Counter(case['slice'] for case in self.cases).items():
            surfaces = Counter(case['surface'] for case in self.cases if case['slice'] == slice_name)
            self.assertEqual(surfaces['cmd-t'], surfaces['mini'], slice_name)
            self.assertEqual(count, surfaces['cmd-t'] * 2)

    def test_cases_are_consistent(self):
        ids = [case['id'] for case in self.cases]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertEqual(len({case['query'] for case in self.cases}), len(self.cases))
        for case in self.cases:
            with self.subTest(case=case['id']):
                self.assertIn(case['intent'], LABELS)
                self.assertEqual(case['context']['surface'], case['surface'])
                self.assertTrue(case['candidates'])
                self.assertTrue(all(0 <= index < len(self.data['items'][case['surface']]) for index in case['candidates']))
                if case['slice'] in LABELS:
                    self.assertEqual(case['slice'], case['intent'])

    def test_invented_addresses_only(self):
        for item in self.data['items']['cmd-t']:
            if 'url' in item:
                self.assertRegex(item['url'], r'^https://[a-z.]+\.example/')

    def test_lexical_tiers_follow_the_extension(self):
        tiers = json.loads(node(str(HERE / 'lexical-tiers.mjs')))
        self.assertEqual(set(tiers), {case['id'] for case in self.cases})
        self.assertTrue(set(tiers.values()) <= {0, 1, 2})
        by_id = {case['id']: case for case in self.cases}
        self.assertTrue(all(tiers[name] == 2 for name, case in by_id.items() if case['slice'] == 'quick_answer'))
        local = [tiers[name] for name, case in by_id.items() if case['slice'] == 'navigate_local']
        self.assertGreater(local.count(2), len(local) * 0.8)
        asks = [tiers[name] for name, case in by_id.items() if case['slice'] == 'ask_aux']
        self.assertEqual(set(asks), {0})


class DatasetTest(unittest.TestCase):
    def test_input_format_matches_the_daemon_prefix(self):
        self.assertEqual(build_dataset.format_input('mini', 0, 2, 'code', 1, '  Open   Notes '),
                         '[s=mini p=0 t=2 a=code l=1] open notes')

    def test_guard_rejects_benchmark_queries_and_near_copies(self):
        guard = build_dataset.LeakGuard(make_cases.CASES)
        self.assertTrue(guard.is_leaky('Summarize this article'))
        self.assertTrue(guard.is_leaky('please write a haiku about the first snow'))
        self.assertFalse(guard.is_leaky('kubernetes pod disruption budget'))

    def test_build_is_clean_and_complete(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / 'dataset'
            with contextlib.redirect_stdout(io.StringIO()):
                build_dataset.build_dataset(out, seed=7)
            stats = json.loads((out / 'dataset-stats.json').read_text())
            rows = [json.loads(line) for name in ('train', 'val') for line in (out / f'{name}.jsonl').open()]
        self.assertGreaterEqual(stats['totalRows'], 40000)
        self.assertEqual(stats['leakAudit']['train'], {'exactLeaks': 0, 'nearDuplicateLeaks': 0})
        self.assertEqual(stats['leakAudit']['val'], {'exactLeaks': 0, 'nearDuplicateLeaks': 0})
        self.assertEqual({row['label'] for row in rows}, set(range(len(LABELS))))


class CatalogTest(unittest.TestCase):
    def test_entries_build_offline(self):
        script = ("import {catalogEntries} from './scripts/launcher-ml/gen_static_catalog.mjs';"
                  "console.log(JSON.stringify(catalogEntries()));")
        entries = json.loads(node('--input-type=module', '-e', script))
        ids = [entry['id'] for entry in entries]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertEqual({entry['kind'] for entry in entries}, {'command', 'settings', 'skill'})
        self.assertTrue(all(entry['text'] for entry in entries))


if __name__ == '__main__':
    unittest.main()
