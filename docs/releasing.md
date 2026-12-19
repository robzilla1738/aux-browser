# Releasing the Mac app

A release goes through four scripts. The [Release workflow](../.github/workflows/release.yml) runs them one step at a time on the release Mac, and you can run the same commands by hand.

| Step | Script | Output |
| --- | --- | --- |
| Build | [scripts/mac/build.py](../scripts/mac/build.py) `all --release --build N` | The unsigned app, built from the official optimized browser with dSYMs, and `receipt.json` |
| Sign | [scripts/release/sign.py](../scripts/release/sign.py) `--identity developer-id` | The app signed inside out with its entitlements, launch constraint, provisioning profiles and helper launch policies, plus `sign-receipt.json` |
| Package | [scripts/release/package.py](../scripts/release/package.py) | A notarized and stapled DMG, the update ZIP, deltas, `updates/appcast.xml` signed with EdDSA and ML-DSA-65, `latest.json` and `package-receipt.json` |
| Publish | [scripts/release/publish.py](../scripts/release/publish.py) | The downloads, uploaded create-only to R2 and read back from their public URLs, plus `SHA256SUMS` |

Only a release build compiles in the update feed and its key ([flags.release.gn](../chromium/flags.release.gn)). A development build has neither, so it can never update itself into a published release.

## The release Mac

Register a self-hosted runner on an Apple silicon Mac running macOS 15 or later, with the labels `self-hosted`, `macOS`, `ARM64` and `aux-release`. The Mac needs:

- The tools `build.py check` asks for: Xcode and its command line tools, Python 3.14 or later, Node.js 26, pnpm 11.27.1, CMake, `zstd` and Chromium's headless shell. The jobs use these from the Mac rather than installing their own.
- A dedicated Chromium checkout made as [scripts/mac/README.md](../scripts/mac/README.md#release-build) describes, with `checkout_pgo_profiles` set in its `.gclient`.
- A folder for release outputs that persists between runs. Earlier releases stay there so later builds can make deltas from them.

Give the runner its own macOS user. The workflow imports the signing identity into a temporary keychain and puts that keychain on the user's search list for the length of the job, then removes it ([ci-secrets.sh](../scripts/release/ci-secrets.sh)).

## Repository settings

Add these under **Settings → Secrets and variables → Actions**.

### Secrets

| Secret | What it holds | Used by |
| --- | --- | --- |
| `AUX_DEVELOPER_ID_P12` | Base64 of a `.p12` export of the team's **Developer ID Application** certificate and its private key | build (sign), package (DMG signature) |
| `AUX_DEVELOPER_ID_P12_PASSWORD` | The password of that `.p12` | build, package |
| `AUX_DAEMON_PROFILE` | Base64 of the Developer ID provisioning profile for App ID `dev.aux.browser.daemon`, with keychain group `<TEAM>.dev.aux.local` | build |
| `AUX_PQ_BROKER_PROFILE` | Base64 of the Developer ID provisioning profile for App ID `dev.aux.browser.pq-floor-broker`, with keychain group and app group `<TEAM>.dev.aux.pq.release-floor`. It must be valid for at least two more years. | build |
| `AUX_CRASH_DSN` | The Sentry DSN that crash reports go to (`https://KEY@HOST/PROJECT`) | build |
| `AUX_NOTARY_KEY` | The App Store Connect API key (`.p8` contents), with the Developer role | package |
| `AUX_NOTARY_KEY_ID` | That key's ID | package |
| `AUX_NOTARY_ISSUER` | The issuer ID of the App Store Connect team | package |
| `AUX_SPARKLE_ED_KEY` | Sparkle's EdDSA private key, as `generate_keys -x` exports it. Its public key is `aux_sparkle_public_ed_key` in flags.release.gn. | package |
| `AUX_PQ_RELEASE_KEY` | The ML-DSA-65 release root's PKCS#8 PEM ([pq-release-trust.md](../scripts/release/pq-release-trust.md)) | package |
| `SENTRY_AUTH_TOKEN` | A Sentry token that can upload debug files | package |
| `AUX_R2_ACCOUNT_ID` | The Cloudflare account that holds the downloads bucket | publish |
| `AUX_R2_ACCESS_KEY_ID` | An R2 API token with Object Read & Write on that bucket | publish |
| `AUX_R2_SECRET_ACCESS_KEY` | That token's secret | publish |

### Variables

| Variable | Value |
| --- | --- |
| `AUX_RELEASE_ROOT` | The release Mac's persistent output folder |
| `AUX_CHROMIUM_SRC` | The release Mac's Chromium `src` |
| `SENTRY_ORG`, `SENTRY_PROJECT` | Where dSYMs are uploaded |
| `AUX_R2_BUCKET` | The downloads bucket (`aux-downloads` when unset) |

### Branch, tag, environment and Actions settings

Apply [.github/settings](../.github/settings/README.md) once as the repository admin, and again after changing it:

```sh
sh scripts/github/apply-settings.sh --repo OWNER/NAME          # print the plan
sh scripts/github/apply-settings.sh --repo OWNER/NAME --apply  # apply it
```

Every Release job runs only when `robzilla1738` starts it from `main`, and publish also waits for his approval of the `release` environment. `scripts/source.py` checks that the workflow keeps to this.

## Guest acceptance

Package refuses to notarize a build that carries the post-quantum updater until a guest has seen that updater install a later build. The check runs in a disposable clone of a [Tart](https://tart.run) macOS 15 or later image prepared once on the release Mac: no Aux installed, an admin user that logs in at boot with passwordless `sudo`, the Tart Guest Agent (or SSH with a key), `/usr/bin/python3`, and the acceptance CA made with `python3 -IB scripts/release/guest_acceptance.py make-ca --base-vm IMAGE` and trusted in the guest by hand.

Package build N with `--skip-notarize` and the last published build as `--previous`, then:

```fish
python3 -IB scripts/release/guest_acceptance.py run --base-vm aux-acceptance \
    --from $root/releases/PREVIOUS --to $root/releases/N --output $root/releases/N/pq-acceptance.json
```

When N brings a new updater, accept N's own instead: package a later build against N and run `--from` N `--to` that build. `guest_acceptance.py --help` describes the rest.

## Make a release

Run **Release** from the Actions tab. Use the same build number for every step, and pick the next number after the last published build.

1. **build**: builds the release app into `builds/N` and signs it into `releases/N`. Signing refuses a browser that wasn't built from flags.release.gn, a provisioning profile that doesn't match the team, certificate, groups or two-year minimum, and any Mach-O the team didn't sign. It runs the signed floor broker once so macOS accepts its signature, entitlements and profile together.
2. **Guest acceptance**: as [above](#guest-acceptance).
3. **package**: put the release notes in the checkout, for example `release-notes/N.md`, and pass that path as `notes`. List the earlier builds to make deltas from in `previous`. Packaging notarizes and staples the app and the DMG, makes the update ZIP and deltas, and signs the feed. It uploads the dSYMs to Sentry and keeps `appcast.xml`, `latest.json` and the receipt as a workflow artifact. A phased rollout is the default; `critical` offers the update to everyone at once.
4. **publish**: once approved, uploads the DMG, ZIP and deltas create-only, so a published file is never replaced. It then reads each one back from its public URL and creates the GitHub pre-release `v<version>-N` with every file and `SHA256SUMS`. Last, it opens a pull request that points the [Homebrew cask](../packaging/homebrew/Casks/aux.rb) at the new DMG.
5. **Website**: deploy the artifact's `appcast.xml` to `/updates/appcast.xml` and `latest.json` to the download page's `release/latest.json`, only after publish has read the downloads back. People get the update when the feed changes.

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

The runtime and memory tables need no source change: the build generates them from the staged modules. `build.py check` stops if the committed pins don't accept them (`modules.py check` gives the reason). Earlier pins stay, so a build that keeps a previous signed copy still works. In the Release workflow, put the staged folder on the release Mac and pass its path as `modules`.
