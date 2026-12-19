"""Exercise signing input substitution with synthetic identities."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import configure
from replay import digest


class IdentityTests(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        root = Path(work.name).resolve()
        templates = root / 'identity'
        templates.mkdir()
        (templates / 'peer.cc.in').write_text('team="@SIGNING_TEAM@"')
        (templates / 'policy.swift.in').write_text('team="@SIGNING_TEAM@"')
        (root / 'identity.json').write_text(json.dumps({
            'peer.cc': digest(b'team="ABCDE12345"'),
            'policy.swift': digest(b'team="ABCDE12345"'),
        }))
        here = patch.object(configure, 'HERE', root)
        here.start()
        self.addCleanup(here.stop)

    def test_all_sources_use_the_same_identity(self):
        self.assertEqual(configure.render('ABCDE12345'), {
            'peer.cc': b'team="ABCDE12345"',
            'policy.swift': b'team="ABCDE12345"',
        })

    def test_wrong_or_malformed_team_is_rejected(self):
        for team in ['ABCDE99999', 'bad', 'ABCDE1234/', '']:
            with self.subTest(team=team), self.assertRaises(ValueError):
                configure.render(team)

    def test_template_edit_requires_repin(self):
        (configure.HERE / 'identity/peer.cc.in').write_text('team="other"')
        with self.assertRaisesRegex(ValueError, 'template mismatch'):
            configure.render('ABCDE12345')
