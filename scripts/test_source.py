"""The release workflow exception in scripts/source.py holds only for the workflow it was reviewed as."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('source', ROOT / 'scripts/source.py')
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)
RELEASE = (ROOT / source.RELEASE_WORKFLOW).read_text()


class ReleaseWorkflow(unittest.TestCase):
    def test_accepts_the_release_workflow(self):
        self.assertTrue(source.manual_only(RELEASE))

    def test_refuses_each_weakening(self):
        cases = {
            'another trigger': ('on:\n  workflow_dispatch:', 'on:\n  push:\n  workflow_dispatch:'),
            'pull_request_target': ('on:\n  workflow_dispatch:', 'on:\n  pull_request_target:\n  workflow_dispatch:'),
            'inline triggers': ('on:\n  workflow_dispatch:\n', 'on: [workflow_dispatch, push]\nlater:\n'),
            'write by default': ('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'),
            'no default permissions': ('permissions:\n  contents: read\n', ''),
            'publish without reviewers': ('    environment: release\n', ''),
            'reviewers only in a comment': ('    environment: release\n', '    # environment: release\n'),
            'another environment': ('    environment: release\n', '    environment: release-fast\n'),
            'publishing secret before review': ('${{ secrets.AUX_NOTARY_ISSUER }}', '${{ secrets.AUX_R2_SECRET_ACCESS_KEY }}'),
            'every secret before review': ('${{ secrets.AUX_CRASH_DSN }}', '${{ toJSON(secrets) }}'),
            'indexed secret before review': ('${{ secrets.AUX_CRASH_DSN }}', "${{ secrets['AUX_R2_ACCOUNT_ID'] }}"),
            'secret in the workflow env': ('${{ vars.AUX_RELEASE_ROOT }}', '${{ secrets.AUX_R2_ACCOUNT_ID }}'),
            'another actor': ("github.actor == 'robzilla1738' && github.triggering_actor", "github.actor == 'someone' && github.triggering_actor"),
            're-run by another actor': ("github.triggering_actor == 'robzilla1738'", "github.triggering_actor != ''"),
            'another branch': ("github.ref == 'refs/heads/main' && inputs.step == 'build'", "github.ref != '' && inputs.step == 'build'"),
            'guard reopened with or': ("&& inputs.step == 'build'", "&& inputs.step == 'build' || true"),
            'job without the guard': ("    if: github.actor == 'robzilla1738' && github.triggering_actor == 'robzilla1738' && github.ref == 'refs/heads/main' && inputs.step == 'package'", "    if: inputs.step == 'package'"),
            'write before review': ("&& inputs.step == 'build'\n",
                                    "&& inputs.step == 'build'\n    permissions:\n      contents: write\n"),
        }
        for name, (old, new) in cases.items():
            with self.subTest(name):
                self.assertIn(old, RELEASE)
                self.assertFalse(source.manual_only(RELEASE.replace(old, new, 1)))


if __name__ == '__main__':
    unittest.main()
