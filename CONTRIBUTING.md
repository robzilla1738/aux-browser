# Contributing to Aux

Aux has one maintainer, who reviews and merges every change ([governance](GOVERNANCE.md)).

1. For anything bigger than a small fix, open an issue first so the approach can be agreed. Use the bug or feature template.
2. Fork the repository, work on a branch and open a pull request against `main` using the template. Keep each pull request to one change, with a regression test where behavior changed.
3. CI runs on the pull request. A first-time contributor's runs wait for approval, and forks never receive secrets.
4. The maintainer reviews it and merges it by squash or rebase.

Before opening the pull request, run `pnpm test` for JavaScript or TypeScript changes, the Swift package tests for iOS changes, and `python3 -B chromium/replay.py verify` with `python3 -B -m unittest discover -s chromium -p 'test_*.py'` for native changes. Run `python3 -B scripts/source.py` (Python 3.11 or later and Gitleaks 8.30.1) and inspect any new match privately. Use invented data only. Include the upstream URL, version, license and required notices with any third-party material.

Contributions are made under the [Apache License 2.0](LICENSE). Report security issues as [SECURITY.md](SECURITY.md) describes.
