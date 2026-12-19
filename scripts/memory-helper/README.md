# Memory tests

The helper indexes local notes and runs retrieval and launcher models on the Mac. These checks use disposable notes and a separate Core ML cache. The checkout provides the Swift helper, build tools and synthetic fixtures. Large model files are supplied separately.

## Packaging tests

With Python 3.11 or later and Zstandard on PATH, run this at the repository root.

```sh
python3 -B scripts/memory-helper/test_distribution.py
```

The browser workflow runs these tests with synthetic inputs. They cover deterministic packaging, digest validation, unexpected files, symlinks and separation from release signing.

## Run the integration tests

Use an Apple silicon Mac with macOS 15 or later, Xcode, Swift 6, Node.js 26, Python 3.11 or later and Zstandard. Run `pnpm run setup` at the repository root first. Choose one of the following commands and use a new output directory for each build.

### From a fresh checkout

```sh
sh scripts/memory-helper/check-release.sh out/memory-test
```

This downloads the [Aux 833 ZIP](https://withaux.com/downloads/Aux-1.0.0-833.zip) (464 MB), verifies its SHA-256 digest, and extracts only the model directory into temporary storage. It never installs or launches the app. The manual **Browser** workflow runs this same check. Push and pull request jobs use synthetic packaging fixtures.

### From a local app or model directory

If you already have the matching app, you can run the check offline.

```sh
sh scripts/memory-helper/check-development.sh /Applications/Aux.app out/memory-test
```

You can also pass the folder containing the pinned `model.json` in place of the app path.

### What gets tested

The script compiles a separate arm64 helper without debug paths, builds the two seed groups and runs both daemon test files. They exercise fresh seeding, ranking, the launcher classifier and embeddings, edits and recovery after a missed watch event. In CI, provide a read-only copy of the model directory and a fresh output directory per run. No signing account, credentials or service connection are needed.

To rerun the tests without rebuilding, use the directory containing both `memory-distribution/` and `bundled-seed.json`.

```sh
env AUX_TEST_MEMORY_DISTRIBUTION=out/memory-test node --test apps/daemon/test/memory-index.test.mjs apps/daemon/test/memory-seed.test.mjs
```

The fixture includes `development.json` with the model, runtime and seed digests. Keep the fixture out of source control. Production builds require a signing identity and write separate native pins and release records. A development fixture is only for tests.

## Release distribution

A release build signs the helper and writes the daemon's `AuxMemoryModelPins.inc` and `pins.json` beside `memory-distribution/` and `bundled-seed.json`. Pass the identity's SHA-1, or `-` for an ad hoc local check, and optionally `--keychain`. Build the model from `--publisher-cache`, or reuse a previous output's model group unchanged with `--inherit-model`.

```sh
python3 -B scripts/memory-helper/build-distribution.py --unsigned-helper "$helper" --identity "$identity" --keychain "$keychain" --inherit-model "$previous" out/memory-release
```

The packaging tests build an ad hoc release from synthetic inputs. They check that the table matches the one [tables.py](../../apps/daemon/native/owner/archives/tables.py) derives from the packaged descriptors. They also check that reference staging rebuilds the same seed.

## Model inputs

The local import reads only the model directory in the app bundle. It never reads account or browsing data. If you use a standalone model directory, it must contain the original `model.json` and its files. The SHA-256 digest of `model.json` must be `a24507595c70d5f28f8d53819e79ecbd3d312f858caf39d8c2f69e527a3b842f`. This descriptor pins all 22 payload files, including the notices. The builder checks the descriptor before reading its list and verifies every file it stages. A previous distribution stores this directory at `memory-distribution/models/<digest>/<generation>/` beside the generation pointer.

- The retrieval model uses [Bekko Embedding v1 a8m](Bekko-LICENSE.txt) by Yuichi Tateno. Its 64-token and 512-token Core ML graphs, quantized embeddings, tokenizer data and `NOTICE.txt` must travel together.
- The launcher also needs `intent-router-64.mlmodelc`, `router-vocab.txt` and `ROUTER-LICENSE.txt`. This fine-tuned classifier is based on [Google Research BERT-Mini](https://huggingface.co/google/bert_uncased_L-4_H-256_A-4), and `ROUTER-LICENSE.txt` carries its Apache 2.0 notice. [scripts/launcher-ml](../launcher-ml/README.md) trains and exports it from synthetic data; pass the result with `--router-artifact`.
- The helper links [deunicode](../../apps/memory-helper/Resources/deunicode/LICENSE) into its executable. The distribution includes that license.

Recompiling the retrieval graphs can change the descriptor digest even with the same weights. For a new model generation, review its contents, licensing and compatibility before changing the pin.
