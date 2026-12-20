# Mac app build

[build.py](build.py) builds the complete unsigned Aux.app for Apple silicon from this checkout, pinned public downloads and a dedicated Chromium checkout. It never signs, notarizes, installs, launches or uploads anything. The result is an assembly with a receipt that names every input: a fast development build by default, or with `--release` the official optimized browser that [the release scripts](../../docs/releasing.md) sign, notarize and package.

## Requirements

- An Apple silicon Mac with Xcode 27 and its command line tools. The terminal's pinned Zig toolchain also needs Rosetta.
- Python 3.14 or newer, Node.js 26, pnpm 11.27.1, CMake, Git and curl.
- Chromium's headless shell for drawing pictures: `npx playwright install chromium-headless-shell`, or set `AUX_HEADLESS_SHELL`.
- Chromium's [depot_tools](https://chromium.googlesource.com/chromium/tools/depot_tools) on your `PATH` for `gclient`, `gn` and `autoninja`.
- A dedicated Chromium checkout for Aux only. The build writes the reviewed delta into it and keeps its build directory between runs. Chromium's own [Mac checkout guide](https://chromium.googlesource.com/chromium/src/+/main/docs/mac_build_instructions.md) creates one. Expect about 100 GB of disk space and several hours for the first browser build.
- A new output directory outside this repository and a clean Git checkout. The assembly stops if a source file changes while it runs.

## Build

Run from the repository root in fish. `src` is the dedicated Chromium checkout and `out` is a new directory.

```fish
set src ~/chromium-aux/src
set out ~/aux-build
python3 -IB scripts/mac/build.py all --sync --chromium $src --output $out --downloads ~/aux-downloads
```

`--sync` checks out the pinned Chromium revision and runs `gclient sync` and its hooks. Leave it out when the checkout is already synced. `--downloads` keeps the download cache across builds; every file is checked against its pinned SHA-256 before use. The finished app is `$out/Aux.app` and its receipt is `$out/receipt.json`.

The steps can run one at a time in the order shown by `python3 scripts/mac/build.py --help`. Each step writes a new folder under the output directory. To rebuild after a source change, use a new output directory and the same Chromium checkout. The Chromium step records the delta it applied in `.aux-delta.json` and rewrites only the files whose content changed, so Ninja rebuilds only what depends on them.

| Step | Result |
| --- | --- |
| `check` | Checks the tools, the Computer Use package snapshot and the Chromium delta inventory. |
| `fetch` | Downloads and verifies the public inputs listed below and clones the pinned updater sources ([sources.json](sources.json)). |
| `reference` | Stages the Aux 833 reference inputs and regenerates the daemon's runtime and memory tables. |
| `chromium` | Checks every gitlinked dependency and applies the delta configured for the release team. With `--release` it also stages Sparkle. |
| `browser` | Writes `out/AuxFast/args.gn` from [flags.dev.gn](../../chromium/flags.dev.gn), then builds `chrome` and `native_cli_open`. With `--release` it uses `out/AuxRelease` and [flags.release.gn](../../chromium/flags.release.gn) instead. |
| `web` | Installs the locked packages, builds the daemon JavaScript and the extension and draws the built-in skill icons. |
| `daemon` | Builds the Node.js and Brotli static libraries and links the native daemon. |
| `helpers` | Builds the Computer Use helper, the memory helper, the macOS utilities module and node-pty. |
| `updater` | Builds the post-quantum Sparkle updater and its floor broker for the release team with [pq-updater-build.mjs](../release/pq-updater-build.mjs). Assembly checks its receipt in every build and installs it only in a release. |
| `assemble` | Composes the app with [assemble.py](assemble.py) and writes the receipt. |

CPU-heavy steps take the lock file named by `AUX_BUILD_LOCK` (default `/tmp/aux-build.lock`), so two builds on one Mac take turns.

## Open a development build

A development build runs beside an installed Aux and never reaches it. Which kind of build it is was fixed when it was built: a development build binds its own loopback ports (daemon 21620, browser DevTools 45303, against a release's 21520 and 45203; [aux-ports.json](../lib/aux-ports.json)), runs signed ad hoc with no team and no Keychain access group of Aux's, and keeps its state, caches, logs and Keychain items in a home of its own, which the browser hands its daemon and helpers in place of your account's. Open one with:

```fish
node scripts/aux.mjs --build $out
```

[aux.mjs](../aux.mjs) checks the build receipt, the package marker and the daemon policy before anything starts and refuses an installed copy. It signs the assembly ad hoc into `$out/signed-development` with [sign.py](../release/sign.py), once per assembly, refuses while another development build holds the development ports, opens the signed copy in a new temporary home and owns the browser's process group until it exits. Control-C quits it. The temporary home is removed when Aux quits, or kept with `--keep-home`, and kept whenever Aux ends with an error. To keep one home between launches of the same build, make a private folder (`mkdir -m 700 ~/aux-dev-home`) and pass it with `--home`; it must be yours, mode 0700, and not your account's home. A development build's Keychain items live in your login keychain under names that include its home, so they never meet an installed Aux's, and they stay there after the home is removed.

An ad hoc development build pairs with the home it first ran in: macOS lets only that exact build read the Keychain items it left there, so after a rebuild use a fresh home (the launcher's default) rather than reusing one, which isn't supported.

Browser switches go after `--`; only development switches are accepted (UI DevTools, layout tweaks and logging). If Aux refuses to start, the reason is in the development home's `Library/Logs/Aux/startup-refusal.log`. For quick UI iteration on top of a finished build, `python3 scripts/ui-dev.py build --base $out --chromium $src` recompiles only the browser (and, with `--web`, the pages), assembles a new output next to `$out`, and `ui-dev.py launch` opens it with UI DevTools and layout tweaks.

## Release build

`--release` builds what Aux ships: an official Chromium build (`is_official_build`, ThinLTO, Chromium's own profile-guided optimization) with debug symbols, the Aux update channel compiled in and none of Chromium's test pseudo-locales. It differs from the development build only in [flags.release.gn](../../chromium/flags.release.gn) and in carrying the updater; both share the same source delta and components. Only the release compiles in the update feed and its signing key, so a development build has no Sparkle and never offers itself a published release. The optimization profile comes from Chromium's servers through a `gclient` hook, so the checkout's `.gclient` needs it:

```python
solutions = [{
    "name": "src",
    "url": "https://chromium.googlesource.com/chromium/src.git",
    "managed": False,
    "custom_vars": {"checkout_pgo_profiles": True},
}]
```

```fish
python3 -IB scripts/mac/build.py all --release --sync --chromium $src --output $out --downloads ~/aux-downloads
```

The `check` step stops if the profile is missing. A first official build takes several hours and about 100 GB for its build folder. Assembly checks that the browser came from those flags and that `Aux Framework.dSYM` matches the shipped framework, and records every dSYM for crash symbolication. The result is still unsigned; [releasing](../../docs/releasing.md) covers signing, notarization and the update feed.

### Prepare a build for Developer ID signing

The default unsigned build uses the public 833 memory runtime, which contains a local build path. Before building a release for distribution, refresh that runtime. The command below builds the helper from source, signs the runtime, keeps the verified model and the other pinned modules, and stages a new module folder. It needs the 833 ZIP in the download cache and the SHA-1 of your Developer ID Application identity. A maintainer who already has a complete set of clean signed modules can use those directly.

```fish
python3 -IB scripts/release/modules.py refresh-memory --archive ~/aux-downloads/Aux-1.0.0-833.zip --identity "$sha1" "$modules"
python3 -IB scripts/mac/build.py all --release --build $number --sync --chromium $src --output $out --downloads ~/aux-downloads --from-source-modules "$modules"
```

Use a fresh folder for each output. For a local dry run, pass `--identity -` to sign the runtime ad hoc. The Mac build itself stays unsigned. Developer ID signing and packaging both check the app's Mach-O files for local build paths.

## Inputs

| Input | Source |
| --- | --- |
| Browser, CLI, WebKit bridge | This repository's Chromium delta and sources, compiled in the dedicated checkout. |
| Native daemon | [apps/daemon/native/owner](../../apps/daemon/native/owner), linked against libraries built from the pinned Node.js 26.5.0 and Brotli 1.2.1 archives. |
| Daemon JavaScript, extension, terminal | This repository, built from the locked packages. |
| Built-in skill icons | Drawn by [make-skill-icons.mjs](../make-skill-icons.mjs) from the Simple Icons and Lucide packages the extension locks. |
| Computer Use helper, memory helper | [apps/computer-use-helper](../../apps/computer-use-helper) and [apps/memory-helper](../../apps/memory-helper). |
| node-pty | Microsoft's node-pty 1.1.0 npm package, compiled from its C++ sources by [node_pty.py](node_pty.py) against the Node.js 26.5.0 headers and node-addon-api 7.1.1 ([inputs.json](inputs.json)). |
| Stock Sparkle | The pinned Sparkle 2.10.0 publisher archive, used for the release browser link. |
| Updater | Sparkle 2.10.0 and BoringSSL at the commits in [sources.json](sources.json), built with [Aux's patch, verifier and floor broker](../release/pq-release-trust.md#the-mac-updater). |
| Agent runtime, memory distribution, PDF and macOS utilities modules, update settings and extension identity | The [public Aux 833 download](https://withaux.com/downloads/Aux-1.0.0-833.zip), verified by digest. |

The browser and daemon pin the PDF and macOS utilities modules by digest, and the daemon compiles the runtime and memory tables in, so assembly uses the 833 reference copies. A release can use source-built, signed copies instead with `--from-source-modules` ([releasing](../../docs/releasing.md#refresh-a-fixed-component)). The `helpers` step still builds the macOS utilities module from [its source](../../apps/macos-utilities-addon) for comparison. The PDF module needs its own Chromium and PDFium checkout; see [apps/pdf-module](../../apps/pdf-module/README.md). In a release, the updater replaces the stock framework only after assembly checks its receipt (production release roots, the release origin, the Keychain floor store and the release team) and that it exports every symbol the browser links. The extension identity is the public key from the packaged manifest. It fixes the component extension's ID, which the browser expects. The update settings from the packaged Info.plist are checked against the release browser, whose feed and key come from flags.release.gn.

## Reference inputs only

To stage the reference inputs without a full build:

```sh
curl --proto '=https' --fail --location --output Aux-1.0.0-833.zip https://withaux.com/downloads/Aux-1.0.0-833.zip
python3 -IB scripts/mac/reference-inputs.py Aux-1.0.0-833.zip out/mac-reference
python3 -IB apps/daemon/native/owner/archives/tables.py Aux-1.0.0-833.zip out/mac-tables
```

The reference step verifies the archive before extracting these dependencies. It checks the runtime inventory against the packaged files and regenerates the memory seed. The daemon table generator checks both headers against the reference build's hashes. The reference step never extracts the browser executable, installs the app or runs its code.

## Tests

```sh
python3 -IB scripts/mac/test_reference_inputs.py
python3 -IB scripts/mac/test_build.py
```

The tests run offline. They cover the download and source pins, incremental Chromium sync, node-pty staging, the updater receipt check and the parts of assembly that do not need a built browser. The updater's own tests are in [scripts/release](../release/pq-release-trust.md#tests).

## Distribution

The output is unsigned. Running it on another Mac, or with the production Keychain groups and update channel, needs the release signing and notarization described in [releasing](../../docs/releasing.md).
