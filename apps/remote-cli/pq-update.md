# Portable CLI updates

Run `aux update` to update a copy installed by [install.sh](install.sh). The installer also runs this command when it finds version 1.4.0 or later. A first install or an upgrade from an older version relies on HTTPS and the published SHA-256 checksum.

## How the CLI checks a release

1. [The updater](pq-update.mjs) fetches the signed `<artifact>.aux-pq` bundle from `AUX_CLI_BASE_URL`, which defaults to `https://withaux.com/cli`. The artifact is `aux.mjs` for Node or `aux-linux-<arch>` for a Linux executable.
2. [Release verification](../../scripts/release/pq-release-trust.mjs) checks the ML-DSA-65 signature against the [roots built into the CLI](../../scripts/release/pq-release-roots.json), the channel and the signing root’s allowed release range. It checks the release against the minimum accepted version and signing epoch recorded in `release-floor.jsonl`. The CLI also rejects a version older than the running copy. An equal version needs no download.
3. For a newer release, the updater downloads the artifact into a private directory beside the installation, enforces the signed size limit and checks the SHA-256 digest. It verifies the staged copy and runs it with `--version`.
4. The updater records the new minimum under a lock, then renames the verified copy over the installed file. If that rename fails, the previous executable can remain installed with the newer minimum already recorded. Retry with the same release or a newer one.

## If an update fails

Exit code 65 means the CLI refused the release. The installer stops. For other update failures, such as an interrupted connection or an unavailable bundle, the installer keeps the installed CLI. Run `aux update` again after the issue clears.

The CLI updates only the installed copy in `AUX_CLI_HOME`. It ignores an incomplete final line in the minimum-version record and replaces it on the next append. A malformed complete record stops the update. The record protects against a remote rollback. Local software running as the same user can change both the file and the CLI.
