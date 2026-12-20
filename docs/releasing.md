# Releasing the Mac app

Build, sign and notarize on a private release Mac. The public [Release workflow](../.github/workflows/release.yml) mirrors the verified downloads to GitHub after approval. The Mac never accepts jobs from this public repository.

| Step | Script | Output |
| --- | --- | --- |
| Build | [scripts/mac/build.py](../scripts/mac/build.py) `all --release --build N` | The unsigned app, built from the official optimized browser with dSYMs, and `receipt.json` |
| Sign | [scripts/release/sign.py](../scripts/release/sign.py) `--identity developer-id` | The app signed inside out with its entitlements, launch constraint, provisioning profiles and helper launch policies, plus `sign-receipt.json` |
| Package | [scripts/release/package.py](../scripts/release/package.py) | A notarized and stapled DMG, the update ZIP, deltas, `updates/appcast.xml` signed with EdDSA and ML-DSA-65, `latest.json` and `package-receipt.json` |
| Publish | [scripts/release/publish.py](../scripts/release/publish.py) | The downloads, uploaded create-only to R2 and read back from their public URLs, plus `SHA256SUMS` |

Only a release build compiles in the update feed and its key ([flags.release.gn](../chromium/flags.release.gn)). A development build has neither, so it can never update itself into a published release.

## The release Mac

Use a dedicated Apple silicon build workspace, the [Mac toolchain and release configuration](../scripts/mac/README.md#release-build), zstd and a directory for earlier published builds. If using Actions, restrict the runner to an owner-only private repository with manual dispatch. Keep signing identities, provisioning profiles, upload credentials and persistent build outputs off public runners.

### Local credentials

Supply credentials only to the step that needs them. Keep key files in an access-restricted temporary directory. The [signing script](../scripts/release/sign.py) accepts a Developer ID Application identity through the local keychain or an explicit `AUX_SIGN_KEYCHAIN` and `AUX_SIGN_IDENTITY`. Set `AUX_DAEMON_PROFILE` and `AUX_PQ_BROKER_PROFILE` to the provisioning profile paths and `AUX_CRASH_DSN` to the crash reporting DSN.

For packaging use `AUX_NOTARY_PROFILE` for notarytool and `AUX_SPARKLE_ED_KEY_FILE` and `AUX_PQ_RELEASE_KEY_FILE` for the existing update keys. Use `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` and `SENTRY_PROJECT` with `--upload-symbols`. The [publishing script](../scripts/release/publish.py) uses `AUX_R2_ACCOUNT_ID`, `AUX_R2_ACCESS_KEY_ID` and `AUX_R2_SECRET_ACCESS_KEY` for the downloads bucket. Only that step needs bucket access.

### Branch, tag, environment and Actions settings

Apply [.github/settings](../.github/settings/README.md) once as the repository admin, and again after changing it:

```sh
sh scripts/github/apply-settings.sh --repo OWNER/NAME          # print the plan
sh scripts/github/apply-settings.sh --repo OWNER/NAME --apply  # apply it
```

The release mirror requires a maintainer dispatch from `main` and approval in the `release` environment. `scripts/source.py` checks that the workflow keeps to this.

## Guest acceptance

Package refuses to notarize a build that carries the post-quantum updater until a guest has seen that updater install a later build. The check runs in a disposable clone of a [Tart](https://tart.run) macOS 15 or later image prepared once on the release Mac: no Aux installed, an admin user that logs in at boot with passwordless `sudo`, the Tart Guest Agent (or SSH with a key), `/usr/bin/python3`, and the acceptance CA made with `python3 -IB scripts/release/guest_acceptance.py make-ca --base-vm IMAGE` and trusted in the guest by hand.

Package build N with `--skip-notarize` and the last published build as `--previous`, then:

```fish
python3 -IB scripts/release/guest_acceptance.py run --base-vm aux-acceptance \
    --from $root/releases/PREVIOUS --to $root/releases/N --output $root/releases/N/pq-acceptance.json
```

When N brings a new updater, accept N's own instead: package a later build against N and run `--from` N `--to` that build. `guest_acceptance.py --help` describes the rest.

## Make a release

1. Build the reviewed commit with a fresh build number. [Refresh the embedded memory helper](../scripts/mac/README.md#prepare-a-build-for-developer-id-signing) first. Sign using Developer ID. Signing and packaging reject Mach-O binaries with local home paths.
2. Complete guest acceptance as described above. Package with the release notes, the previous releases for deltas, and the matching symbol directory. Verify the final DMG in a clean guest before publishing. Keep staged files private until approved.
3. After approval, run `python3 -IB scripts/release/publish.py --release "$release"` on the Mac. It uploads each file once and verifies the public copies. Keep the resulting SHA256SUMS with the signed assembly receipt.
4. Run **Release** from main with the full commit from `sign-receipt.json` under `assembly.commit` and the contents of SHA256SUMS as `checksums`. The hosted Mac validates the revision, downloads and hashes every file, checks the DMG with stapler and Gatekeeper, then creates the GitHub pre-release. The job has no signing keys or pull request permissions.
5. Run `node scripts/release/propose-homebrew-cask.mjs "$release/latest.json" --check` on the release Mac. After verification, omit `--check` to propose the cask change using the maintainer’s GitHub CLI login. This step checks the published release and DMG, runs independently of uploading, and can resume an interrupted proposal.
6. Deploy `latest.json` for the download page and then the signed `updates/appcast.xml`. The feed starts the staged rollout.

Packaging refuses unless the sign receipt shows the Developer ID identity, a release assembly for the production service, and one clean commit that is on `origin/main`. `--override-release-checks` overrides that and records what it overrode.

## Pin the Computer Use SDK

The helper builds the [Computer Use package](../packages/computer-use), a copy of the standalone SDK repository pinned by the SHA-256 digests in [scripts/computer-use.json](../scripts/computer-use.json). `python3 -B scripts/check-sdk.py` verifies it. To update, copy the reviewed SDK files, refresh the digests and run both the package and helper tests.

## Try it without credentials

Every step except publishing can run with no certificate and no secrets:

```fish
python3 -IB scripts/mac/build.py all --release --chromium $src --output $out --downloads ~/aux-downloads
python3 -IB scripts/release/sign.py --assembly $out --identity adhoc $out-signed
python3 -IB scripts/release/package.py --release $out-signed --notes notes.md \
    --sparkle-archive ~/aux-downloads/Sparkle-2.10.0.tar.xz --skip-notarize --override-release-checks
python3 -IB scripts/release/publish.py --release $out-signed --dry-run
```

The ad hoc signature goes through every signing step and check that doesn't need a certificate, so its app can't be distributed. Packaging also needs an EdDSA key file (Sparkle's `generate_keys`) and the ML-DSA release root that the production registry in `sign-receipt.json` names. Without that root it stops before writing anything. [test_package.py](../scripts/release/test_package.py) and the fixture inputs from `pq-release-registry.mjs fixture` exercise the rest offline. `publish.py` refuses anything packaged with `--skip-notarize`.

## Refresh a fixed component

Some components are signed once with Developer ID and then reused by every release until their source changes. The native daemon and the browser pin them by digest, which is why `build.py` takes the copies from the [Aux 833 download](../scripts/mac/README.md#inputs). Each one builds from this repository:

| Component | Build | Pinned in |
| --- | --- | --- |
| PDF module (`aux-pdf.node`) | [apps/pdf-module](../apps/pdf-module/README.md), in its own Chromium 158.0.8127.37 and PDFium checkout | `apps/daemon/native/owner/src/pdf-lifetime.cc`, `apps/daemon/native/owner/swift/daemon-policy.swift.in`, `chromium/identity/chrome/browser/aux/native_peer_policy/AuxFreshBootstrapPolicy.swift.in` |
| macOS utilities module (`aux-macos-utilities.node`) | [apps/macos-utilities-addon/build.sh](../apps/macos-utilities-addon/build.sh) (the `helpers` step builds it too) | `apps/daemon/native/owner/src/utility-lifetime.cc` and the same two Swift policies |
| Agent runtime | [scripts/runtime](../scripts/runtime/README.md) | The runtime table the daemon links (`archives/tables.py`) |
| Memory distribution | [scripts/memory-helper](../scripts/memory-helper/README.md) | The memory table the daemon links |

Build and sign every one of the four from source, then stage, pin and build:

```fish
# Signed with the release identity: the add-ons with codesign --options runtime --timestamp and their identifiers
# (dev.aux.browser.pdf, dev.aux.browser.macos-utilities), the runtime and memory distribution with their own tools.
python3 -B scripts/runtime/sign.py --runtime $runtime_builds --identity $sha1 --out $out/runtime
python3 -B scripts/memory-helper/build-distribution.py --unsigned-helper $helper --identity $sha1 \
    --publisher-cache $models $out/memory
python3 -IB scripts/release/modules.py stage --pdf $out/aux-pdf.node --utilities $out/aux-macos-utilities.node \
    --runtime $out/runtime --memory $out/memory $out/modules
python3 -IB scripts/release/modules.py pin $out/modules --note "what changed"
```

`pin` adds each add-on's digest and size to the four places that pin it, refreshes `chromium/identity.json` for the browser's policy, and checks that all four agree. Commit the result, then build with `--from-source-modules`:

```fish
python3 -IB scripts/mac/build.py all --release --build N --from-source-modules $out/modules --chromium $src --output $build
```

The runtime and memory tables need no source change: the build generates them from the staged modules. `build.py check` stops if the committed pins don't accept them (`modules.py check` gives the reason). Earlier pins stay, so a build that keeps a previous signed copy still works. Keep the staged folder on the release Mac and pass its path with `--from-source-modules`.
