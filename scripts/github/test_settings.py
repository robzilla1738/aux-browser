"""The repository settings in .github/settings stay valid and agree with the workflows, CODEOWNERS and the source check."""
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
SETTINGS = ROOT / '.github/settings'
ACTIONS_APP = 15368  # GitHub Actions, the only app whose check results count
spec = importlib.util.spec_from_file_location('source', ROOT / 'scripts/source.py')
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)


def load(name):
    return json.loads((SETTINGS / name).read_text())


def check_names(workflow):
    """The check run names of a workflow's jobs: each job's name, or its id when it has none."""
    body = (ROOT / '.github/workflows' / workflow).read_text().partition('\njobs:\n')[2]
    names = []
    for job in re.split(r'^  (?=[\w-]+:\s*$)', body, flags=re.M)[1:]:
        assert 'matrix' not in job, f'a matrix job in {workflow} has one check per entry; name each required one'
        named = re.search(r'^    name:\s*(.+?)\s*$', job, re.M)
        names.append(named.group(1) if named else job.split(':', 1)[0])
    return names


class Settings(unittest.TestCase):
    def test_main_requires_review_and_the_browser_checks(self):
        ruleset = load('ruleset-main.json')
        self.assertEqual(ruleset['conditions']['ref_name']['include'], ['~DEFAULT_BRANCH'])
        self.assertEqual(ruleset['bypass_actors'], [{'actor_id': 5, 'actor_type': 'RepositoryRole', 'bypass_mode': 'always'}])
        rules = {rule['type']: rule.get('parameters') for rule in ruleset['rules']}
        self.assertLessEqual({'deletion', 'non_fast_forward', 'required_linear_history', 'pull_request'}, rules.keys())
        review = rules['pull_request']
        self.assertEqual(review['required_approving_review_count'], 1)
        self.assertTrue(review['require_code_owner_review'] and review['dismiss_stale_reviews_on_push'])
        checks = rules['required_status_checks']['required_status_checks']
        self.assertEqual([check['context'] for check in checks], check_names('checks.yml') + check_names('source.yml') + check_names('chromium.yml') + check_names('ios.yml'))
        self.assertTrue(all(check['integration_id'] == ACTIONS_APP for check in checks))

    def test_only_the_admin_moves_or_deletes_release_tags(self):
        # The release workflow creates them; a personal repository can't name GitHub Actions as a bypass.
        ruleset = load('ruleset-release-tags.json')
        self.assertEqual(ruleset['target'], 'tag')
        self.assertEqual({(a['actor_type'], a['actor_id']) for a in ruleset['bypass_actors']}, {('RepositoryRole', 5)})
        self.assertEqual({rule['type'] for rule in ruleset['rules']}, {'update', 'deletion', 'non_fast_forward'})
        tag = re.search(r'gh release create "(v)', (ROOT / source.RELEASE_WORKFLOW).read_text())
        self.assertTrue(tag and ruleset['conditions']['ref_name']['include'] == ['refs/tags/v*'])

    def test_the_maintainer_owns_review_and_release(self):
        owners = (ROOT / '.github/CODEOWNERS').read_text()
        self.assertEqual([line for line in owners.splitlines() if line and not line.startswith('#')],
                         [f'* @{source.MAINTAINER}'])
        environment = load('environment-release.json')
        self.assertEqual(environment, {'name': 'release', 'reviewers': [source.MAINTAINER],
                                       'prevent_self_review': False, 'branches': ['main']})
        self.assertIn(f"    environment: {environment['name']}\n", (ROOT / source.RELEASE_WORKFLOW).read_text())

    def test_actions_default_to_read_only_and_hold_new_forks(self):
        self.assertEqual(load('actions.json'), {
            'workflow': {'default_workflow_permissions': 'read', 'can_approve_pull_request_reviews': False},
            'fork_pr_contributor_approval': {'approval_policy': 'first_time_contributors'}})

    def test_merges_keep_history_linear(self):
        settings = load('repository.json')
        self.assertEqual({key: settings[key] for key in settings if key.startswith(('allow_', 'delete_', 'web_'))}, {
            'allow_squash_merge': True, 'allow_merge_commit': False, 'allow_rebase_merge': True,
            'delete_branch_on_merge': True, 'allow_auto_merge': False, 'web_commit_signoff_required': False})
        rules = {rule['type'] for rule in load('ruleset-main.json')['rules']}
        self.assertIn('required_linear_history', rules)

    def test_the_page_names_the_project(self):
        settings = load('repository.json')
        self.assertTrue(settings['description'] and settings['homepage'].startswith('https://'))
        self.assertEqual((settings['has_projects'], settings['has_wiki']), (False, False))
        topics = load('topics.json')['names']
        self.assertTrue(topics and all(re.fullmatch(r'[a-z0-9][a-z0-9-]{0,49}', topic) for topic in topics))

    def test_the_dry_run_changes_nothing(self):
        env = dict(os.environ, PATH='/usr/bin:/bin')  # without gh, a request would fail
        result = subprocess.run(['sh', ROOT / 'scripts/github/apply-settings.sh', '--repo', 'owner/name'],
                                capture_output=True, text=True, env=env, check=True)
        self.assertIn('PATCH repos/owner/name < repository.json', result.stdout)
        self.assertIn('PUT repos/owner/name/topics < topics.json', result.stdout)
        self.assertTrue(result.stdout.rstrip().endswith('Dry run: nothing was changed. Run again with --apply.'))
        self.assertIn('PUT repos/owner/name/environments/release', result.stdout)


if __name__ == '__main__':
    unittest.main()
