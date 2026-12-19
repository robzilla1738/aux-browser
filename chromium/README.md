# Chromium integration

Aux targets Chromium 159.0.8154.108 on Apple silicon. The source here supports the native Mac CLI, project generation, localized resources and selected native tests. The [Mac app build](../scripts/mac/README.md) builds the complete browser and app from this delta. See the [component guide](../README.md#what-you-can-build) for the pieces you can build separately.

## Source layout

- [base.json](base.json) pins [Chromium](https://chromium.googlesource.com/chromium/src/+/f26d35916422bec2c3e3f8447eb6ecd068c43095) and the [DevTools frontend](https://chromium.googlesource.com/devtools/devtools-frontend/+/40da9a2f224cd64c35cc55d804891e70885339ba) at the revision selected by Chromium's DEPS.
- [tree/overlay](tree/overlay) holds new files at paths relative to Chromium's `src`.
- [tree/patches](tree/patches) contains one full-index Git diff per existing file. A DevTools patch lives at its full path, with paths inside the diff relative to the DevTools repository.
- [tree/manifest.json](tree/manifest.json) records SHA-256 digests for each diff and every resulting file. [NOTICES.md](NOTICES.md) explains the upstream terms and attributions.

## Run the offline checks

Run these from the repository root with Python 3.10 or later, Git, and a C++20 compiler. Set `CXX` to an available compiler if clang++ is unavailable.

```sh
python3 -B chromium/replay.py verify
python3 -B -m unittest discover -s chromium -p 'test_*.py'
python3 -B chromium/tests/organization-inbox-smoke.py chromium/tree/overlay
```

The first command verifies the inventory, hashes all additions and patch inputs, and asks Git to parse the intended targets. The inbox test extracts the actual scheduler and routing code, then exercises them with an in-memory queue and simulated profiles.

## Reproduce the modified files

Supply a local Chromium `src` with the pinned objects for both repositories. The DevTools repository must be at `third_party/devtools-frontend/src`. The source checkout can have a different current revision. Choose a new scratch directory whose parent already exists, outside the source checkout.

```sh
python3 -B chromium/replay.py verify --source /path/to/chromium/src --scratch /path/to/new-projection
```

This reads the pinned Git objects with lazy fetching disabled. It checks the version, DEPS, upstream licenses, preimages and overlay paths. It materializes affected files only, checks all patches before applying modifications in the projection, and verifies every result digest. It leaves the projection in place for inspection. The original checkout, its index and its working files stay unchanged.

## Apply to an independent checkout

For a complete source context, use a separate disposable Chromium checkout already synced to the exact revisions in [base.json](base.json). Check both repositories for local work first. The next command writes files in place after checking both revisions, all target preimages and the absence of each new source. The delta removes eight stock icon layers as part of applying the Aux icon catalog. It does not stage changes. A filesystem error during writing can leave partial changes.

```sh
python3 -B chromium/replay.py apply /path/to/disposable/src
```

## Build the Mac CLI

Start with a fresh checkout of the pinned upstream sources. Choose this route **instead of** applying the unconfigured delta above. The CLI checks the identity of its peer. The public team identifier comes from a verified Aux distribution. No signing certificate or key is needed. The configured source digests in [identity.json](identity.json) reject a different team or changed template. These pins also cover the browser startup policy, which checks a retired directory and its ancestors by digest. Both startup policies use the same checks without a local path input.

Run the following in fish from the Aux repository root. Set `src` to a clean Chromium checkout with synced dependencies and `delta` to a new directory outside both repositories. Use the Mac toolchain described below.

```fish
set src /path/to/chromium/src
set delta /path/to/new-aux-delta
set team (codesign -dvv /Applications/Aux.app 2>&1 | string replace --filter 'TeamIdentifier=' '')
python3 -B chromium/configure.py --team "$team" "$delta"
python3 -B chromium/replay.py --tree "$delta" apply "$src"
mkdir -p "$src/out/AuxFast"
cp -n chromium/flags.dev.gn "$src/out/AuxFast/args.gn"
cd "$src"
gn gen out/AuxFast
autoninja -C out/AuxFast native_cli_open cli_sealed_images_tests
out/AuxFast/cli_sealed_images_tests
```

The result is `out/AuxFast/native_cli_open`. This is the executable for the signed Mac bundle. Building it does not pair a device or grant it access to a running browser. For an independently installed client, see the [portable CLI](../apps/remote-cli/build-tools/README.md).

## Prepare Sparkle

For a browser build with updates enabled, place the pinned publisher framework in the dedicated Chromium checkout before generating the build. From the Aux repository root, set `CHROMIUM_SRC` to the synced checkout.

```sh
curl --proto '=https' --fail --location --output Sparkle-2.10.0.tar.xz https://github.com/sparkle-project/Sparkle/releases/download/2.10.0/Sparkle-2.10.0.tar.xz
python3 -IB chromium/prepare_sparkle.py Sparkle-2.10.0.tar.xz "$CHROMIUM_SRC"
```

The script checks the publisher archive digest and stages the framework and license. The [Mac inputs guide](../scripts/mac/README.md) covers the matching signed development inputs.

## Build the native checks

Use a disposable checkout with the pinned Chromium dependencies, the matching Mac SDK and Chromium depot_tools on your path. Apply the delta as described above. From the Chromium `src` directory, place [flags.dev.gn](flags.dev.gn) at `out/AuxFast/args.gn` in a new build directory. Keep the exact output directory name. The Apple linker checks the working directory and allowed host and product names.

```sh
gn gen out/AuxFast
autoninja -C out/AuxFast aux_startup_progress_deadline_test aux_post_update_warmup_test aux_speculation_policy_test
autoninja -C out/AuxFast chrome/app:generated_resources chrome/app:aux_library_strings components/strings:components_branded_strings
out/AuxFast/aux_startup_progress_deadline_test
out/AuxFast/aux_post_update_warmup_test
out/AuxFast/aux_speculation_policy_test
```

These tests cover startup deadlines, post-update warmup and speculative loads. The offline Python suite also checks the host linker policy against each output inventory. The defaults use static linking and enable media codecs and Widevine support. Review distribution terms before shipping binaries.

## Maintain the delta

Keep new files readable under `tree/overlay`. For modifications, generate each diff with `git diff --binary --full-index` against its pinned base in the correct repository. Update the manifest's patch hash and final source hash together. [stage.py](stage.py) does all three for a folder of files laid out by their Chromium path: `python3 chromium/stage.py --source $src <folder>`. Preserve upstream file headers and update [license coverage](licenses/coverage.json) when paths change. Verify the entire projection after changing a patch or a revision.

Icon tables are overlays of Chromium path commands, mostly `*_icons.inc` beside the views that draw them. Drawings derived from Lucide or Feather are listed under the [Lucide license](licenses/lucide.txt) in the coverage file; the rest are drawn for Aux. [make-native-lucide-icons.mjs](../scripts/make-native-lucide-icons.mjs) writes the Lucide tables from the extension's locked lucide-react. Keep each table's path data, scale and display behavior exact when you change it, and update its coverage entry.

The extension, native authentication and CLI fixtures in [tests](tests) require their own disposable build environments. They are outside the offline workflow. The CLI fixture installs an extension into the specified test profile.

## Native test configuration

The complete browser build is a prerequisite for these tests. The actor target also includes Chromium navigation tests that exercise a confirmation feature which is off by default. Set the feature only in the test process. Use the Mac GPU for the Views tests and run a single job so separate windows cannot compete for focus.

```sh
out/AuxFast/aux_actor_unit_tests --use-gpu-in-tests --enable-features=GlicConfirmTabClose --test-launcher-jobs=1 --test-launcher-retry-limit=0
```

The bookmark animation keeps full layout bounds and clips the visible part of a row. Tests compare the clip to the visible bounds and check the group inset, row interaction and accessibility through reversal.
