# Post-quantum release trust and the Mac updater

Every Aux release that the Mac updater or the portable CLI installs carries an ML-DSA-65 signature from Aux's offline release root. This check is in addition to the existing ones: Sparkle's Ed25519 signatures and Apple's code signature on the Mac, and the published SHA-256 for the CLI's first install. This file describes the root, the signed release format, what each client checks and how to build the Mac updater from source.

## The release root

`pq-release-roots.json` is the only place a release root's public key is written. `pq-release-inputs.mjs` derives every client registry from it: the Mac updater, its floor broker and the portable CLI. `node pq-release-registry.mjs registry mac|cli` prints one. A downloaded manifest never adds a root. If a root's key is `UNSET`, every tool that needs it refuses with a message pointing here.

The private key never enters this repository. To set a root, generate an ML-DSA-65 key pair offline, keep the private key in the distributor's secret store and put the base64 DER SPKI of its public key in `keys.<root id>`. The `targets` entries say from which Mac build and CLI version each root applies.

Tests and fixtures use `pq-release-registry.mjs fixture NEW_INPUTS NEW_KEY`, which writes inputs with the purpose `synthetic-fixture` and the root `synthetic-fixture-root`. A release refuses an updater built from anything but the production inputs.

## Registry and floor

`pq-release-trust.mjs` parses `aux-pq-release-roots-v1`. The registry names a target (`mac` or `cli`, `stable` or `beta`), static sequence, build and epoch floors, and ordered public roots. Each root has a unique ID, a consecutive epoch, a canonical DER SPKI key and an inclusive first and last release sequence. Adjacent root windows must overlap and the last is open-ended. Malformed fields, gaps and non-ML-DSA keys are refused.

To rotate, ship a release signed by root A that embeds A and B, with A ending at a planned sequence and B beginning before it. Publish within the overlap with B. Once a B-epoch floor is recorded, every later update refuses an A signature. Sequence and build only go up.

`aux-pq-release-floor-v1` records are append-only `(kind, channel, sequence, build, epoch)` high-water marks. Reading takes the maximum of every record and the static floor. `recordAcceptedReleaseFloor` needs the store's `appendIfCurrent` to recheck and append in one exclusive transaction, after the bytes are verified and before they are used.

## Release manifest and bundle

`pq-manifest.mjs` encodes one canonical UTF-8 record stream: the key ID, a monotonic release sequence, product kind, channel, version, build, and the SHA-256 and length of every artifact. A 3,309-byte ML-DSA-65 signature covers `Aux release manifest v1\0` followed by the exact manifest bytes. An `AUX-PQ-RELEASE-BUNDLE-V1` file holds a fixed header, the manifest length, the manifest and the signature, so it can be published atomically as one file. Verification takes an installed public key and the caller's kind, channel, minimum sequence and minimum build. The manifest never supplies its own trust root.

`openVerifiedReleaseArtifact` opens a regular file without following a symlink, hashes that descriptor and returns it. An open descriptor does not freeze the file's bytes, so the Mac installer reads the archive through the authenticated reader described below.

A Mac feed carries two kinds of bundle without changing what stock Sparkle reads:

- Each full ZIP and delta is signed as a one-artifact bundle, placed in a `sparkle:auxPqBundle` attribute on its enclosure. Sparkle's Ed25519 signature then covers that XML.
- The exact XML body Sparkle parses is signed as the one `appcast.xml` artifact. That bundle goes on an `auxPqBundle:` line inside Sparkle's trailing signature comment, because a bundle can't sign itself inside the XML it covers.

All bundles of one release carry the same key ID, sequence, version and build. Stock Sparkle 2.10.0 ignores both additions.

## The Mac updater

The app ships Sparkle 2.10.0 built from source with `pq-sparkle-2.10.0.patch`, the ML-DSA verifier and the floor broker. It exports every symbol the publisher's framework does, under the same install name, so the browser links against the stock framework and the updater replaces it in the app.

**Feed.** `Sparkle/SPUExtractSignedFeed.m` reads at most one `auxPqBundle:` line from the signature comment and refuses a missing or duplicate line. `Sparkle/SUAppcastDriver.m` verifies the exact bytes it hands to `SUAppcast` against the app's pinned roots and static floor before parsing. A failed post-quantum check never falls back to Sparkle's timed Ed25519 safe mode. The appcast body and feed bundle travel with each item through `SUSignatures` secure coding, and `SPUInstallationInputData` carries the selected enclosure URL to the installer.

**Native verifier.** `pq-native-verifier.cc` verifies bundles with BoringSSL's ML-DSA-65. It is compiled into both the framework and `Autoupdate`. For an archive it opens an authenticated reader that records a SHA-256 per 64 KiB chunk in the same pass as the signed whole-archive digest. Each later read fetches a complete chunk into a private buffer, checks that chunk's digest and passes on only checked bytes; a changed or truncated chunk poisons the reader. The reader keeps a duplicate of the original descriptor, so a pathname swap can't redirect it. Full ZIP updates stream these bytes to `ditto` over stdin. Modern `.delta` updates read them through a `funopen` callback. Sparkle's legacy XAR delta reads by path and can't use the reader, so the fork refuses it and the update falls back to the full ZIP.

**Floor broker.** `AuxPqFloorBroker.xpc` is an XPC service in `Sparkle.framework/Versions/B/XPCServices`, beside Sparkle's own services, where the nested `Autoupdate` executable can reach it. `pq-floor-broker-service.mm` accepts only the exact installed Sparkle `Autoupdate`, and `Autoupdate` sends requests only to the exact broker (`pq-broker-identity.m`, both pinned to Developer ID code signed by `AUX_SIGNING_TEAM`). Each connection's requirement is set before it resumes, and any other interface method is refused.

`Autoupdate` sends the exact signed appcast body and feed bundle from its verified selection, the selected enclosure URL, its archive bundle and a descriptor for the archive it owns. The broker bounds and decodes every field, verifies the feed signature over the exact bytes Sparkle parsed and derives the chosen enclosure from those bytes (`pq-broker-choice.mm`). The archive bundle's artifact name, version, build, sequence, channel and length must match that enclosure. Downloads are accepted only from the origin frozen into the broker at build time, `https://withaux.com` for every release, and the feed only under the name `appcast.xml` (`AUX_PQ_FEED_ARTIFACT`). Caller-supplied builds, digests or verdicts are never trusted.

The broker then opens an authenticated reader over the received descriptor and advances the floor in one exclusive transaction (`pq-broker-transaction.mm`). It replies with the accepted release, the descriptor's file identity and a duplicate of its install lease only after it reads the new record back. `Autoupdate` compares that identity with its own descriptor, extracts through its own authenticated reader, and keeps the lease through extraction, host termination and the final install. Delta-to-full fallback asks the broker again for the full archive. Neither side reopens the archive by path after acceptance.

A signed release with a lower sequence, build or root epoch than the floor is refused even if its Ed25519 signature is valid. A Keychain failure, malformed record, mismatched descriptor or unavailable broker stops the update and leaves the installed app running. Retrying the same signed archive after a broker crash is idempotent.

**Floor stores.** A person's broker keeps records in the Data Protection Keychain (`pq-keychain-floor.m` through `pq-floor-broker-keychain.m`, service `dev.aux.browser.pq.release-floor.v1`, access group `<team>.dev.aux.pq.release-floor`). Each accepted floor is a new item; items are never updated or deleted, and malformed items, access failures and newer epochs fail closed. The install lease is a file in the app group of the same name (`pq-broker-lease.cc`), so all installers for one user serialize through it. Only the broker is signed with that Keychain and app group, so neither the app nor the installer can remove records. When Sparkle installs as root, for an app the person can't write, the broker runs as root, which has no Data Protection Keychain. It keeps root's records and leases in `/Library/Application Support/dev.aux.browser.pq-release-floor`, owned and writable by root alone (`pq-floor-broker-store.m`). A person's broker reads its Keychain and that root store and takes the highest record of both. If the root store belongs to anyone but root, or others can write it, the read fails and the update waits.

`pq-floor-broker-fixture-store.m` is a file-backed store for disposable fixtures. The broker's build receipt names the store it links, and a release refuses any but the Keychain store.

## Building the updater from source

The updater needs two clean, publisher-pinned checkouts and the team ID the app will be signed with:

- Sparkle at tag 2.10.0, commit `eef1a539a373c1f1a320624b1130fc5de7b2e100`, from `https://github.com/sparkle-project/Sparkle`.
- BoringSSL at commit `ea9f3a34c3977144c45d272be81842fd891a0bdb`, from `https://boringssl.googlesource.com/boringssl`.

```sh
AUX_SIGNING_TEAM=<team ID> node scripts/release/pq-updater-build.mjs \
  <Sparkle checkout> <BoringSSL checkout> <new work directory> <new output directory>
```

It needs Xcode, CMake and Node 26 on an Apple silicon Mac. The steps are:

1. `pq-sparkle-prepare.mjs` clones Sparkle into the work directory, applies the patch, writes `AuxPqReleaseTrust.h` from the Mac registry (`pq-trust-header.mjs`), adds the verifier and broker client to the framework and `Autoupdate` targets and records every changed file in `AuxPqSparklePreparation.json`.
2. `pq-sparkle-link.mjs` checks that receipt, builds a regular `libcrypto.a` for arm64 and macOS 15 from a local clone of BoringSSL, then builds the `Sparkle` scheme with code signing disabled. Both binaries must target macOS 15 and carry no signature beyond the linker's ad hoc one. Its `receipt.json`, written last, records the toolchain, inputs, commands, logs and every framework file.
3. `pq-floor-broker-build.mjs` compiles the broker against the same BoringSSL, with the release origin and signing team built in, into an unsigned XPC bundle with its own receipt.
4. `pq-updater-build.mjs` places the broker in the framework and writes `Sparkle.framework`, `registry.json` and a `receipt.json` naming the purpose, origin, team, Sparkle pin, link and broker receipts and every framework file.

Signing is a separate step. The distributor signs the broker with the Keychain and app-group entitlements and its Developer ID provisioning profile, then the framework and the app. macOS runs the broker only while that profile is valid, so the profile's expiry bounds how long a build can update itself. The signed broker answers `--launch-check` with one line, which shows that macOS accepted its signature and entitlements.

## Portable CLI

The CLI pins the `cli` registry from the same inputs. Each CLI release publishes `<artifact>.aux-pq` beside `aux.mjs` and each Linux binary, with kind `cli` and sequence `MAJOR*1e6+MINOR*1e3+PATCH`. [The CLI update guide](../../apps/remote-cli/pq-update.md) describes how `aux update` checks it and keeps its floor.

## Tests

`node --test scripts/release/pq-*.test.mjs` runs the format, registry, trust header, verifier, broker, lease, Keychain adapter and XPC fixtures on macOS with synthetic roots and a synthetic team. These suites also need inputs:

| Variables | Suites |
| --- | --- |
| `AUX_SPARKLE_SOURCE`, `AUX_PQ_BORINGSSL_SOURCE` (the two pinned checkouts) | Sparkle preparation and the link plan |
| `AUX_PQ_BORINGSSL_INCLUDE`, `AUX_PQ_BORINGSSL_CRYPTO` (BoringSSL's `include` and a regular `libcrypto.a`) | Native verifier, broker choice and broker build |
| `AUX_PQ_SIGNED_APP`, `AUX_SIGNING_TEAM` (a signed Aux.app and its team) | Developer ID requirements |
