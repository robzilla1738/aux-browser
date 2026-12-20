# Repository settings

The GitHub settings this repository relies on, applied with [apply-settings.sh](../../scripts/github/apply-settings.sh). [@robzilla1738](https://github.com/robzilla1738) is the only maintainer: only he pushes to `main`, approves changes and publishes releases. Everyone else contributes through issues and pull requests.

| File | Setting |
| --- | --- |
| `repository.json` | The description and website shown on the repository page; issues are on, Projects and the wiki are off. Pull requests merge by squash or rebase, never with a merge commit, so `main` keeps the linear history its ruleset requires. Merged branches are deleted, auto-merge is off, and web commits need no sign-off. |
| `topics.json` | The topics shown on the repository page. |
| `ruleset-main.json` | The default branch takes changes only through pull requests with one approving review from a code owner ([CODEOWNERS](../CODEOWNERS)), the `browser` and `helper` checks of the [Browser workflow](../workflows/checks.yml), source review, Chromium delta and both iOS jobs passing and a linear history. A new push dismisses earlier approvals. Nobody can force-push or delete it. Only the repository admin role bypasses these rules. |
| `ruleset-release-tags.json` | `v*` tags can only be moved or deleted by the admin role. They are created by the admin role or the reviewed publish job of the [Release workflow](../workflows/release.yml), the only workflow that can write to the repository. A personal repository can't name GitHub Actions as a ruleset bypass, so creation is left to who can write. |
| `environment-release.json` | The `release` environment waits for `robzilla1738` to approve, deploys only from `main`, and lets him approve his own run, since he is the only reviewer. |
| `actions.json` | Workflows from forks wait for approval when the contributor is new to the repository. The default `GITHUB_TOKEN` can only read, and workflows can't approve pull requests. |

`python3 -IB scripts/github/test_settings.py` checks that these files are valid and match the workflows and CODEOWNERS.
