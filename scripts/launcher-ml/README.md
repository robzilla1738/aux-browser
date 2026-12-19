# Launcher intent router

The launcher (Cmd-T and the Mini popup) asks a small on-device classifier what a query is for: opening something local, a web search, a question for Aux, a question about the current page, a command or setting, or recalling something seen before. The memory helper runs it as `intent-router-64.mlmodelc` ([IntentRouter.swift](../../apps/memory-helper/Sources/AuxMemory/IntentRouter.swift)), and the daemon prefixes each query with its context, for example `[s=mini p=0 t=0 a=code l=2] open settings` ([launcher.ts](../../apps/daemon/src/namespaces/launcher.ts)). These scripts train, export and check that model.

## Data

No user data is involved anywhere.

- [cases.json](cases.json) is the held-out benchmark: 600 invented queries over eight slices and both surfaces, each with its expected intent and Ask route, the context the launcher sends and the local items it would match. [make_cases.py](make_cases.py) writes it; `--check` fails when the file is stale. Every name, address and file in it is made up.
- [build_dataset.py](build_dataset.py) composes about 42,000 synthetic training and validation rows from its own vocabularies. It drops any row that matches a benchmark query exactly or nearly (token and content-word overlap, shared three-word runs) and audits both splits at the end.

## Train and export

Use Python 3.11 or later with `torch`, `transformers`, `safetensors`, `scikit-learn`, `scipy`, `numpy` and `coremltools`, on an Apple silicon Mac with Xcode for `coremlcompiler`. Outputs go to `out/launcher-ml`.

```sh
python3 -B scripts/launcher-ml/build_dataset.py
python3 -B scripts/launcher-ml/train_router.py
python3 -B scripts/launcher-ml/export_coreml.py
```

- [train_router.py](train_router.py) fine-tunes Google Research's [BERT-Mini](https://huggingface.co/google/bert_uncased_L-4_H-256_A-4) (`bert_uncased_L-4_H-256_A-4`, Apache 2.0, pinned revision) with a final quantization-aware epoch, fits a temperature on the validation set and folds it into the classifier. It writes the checkpoint, `router-vocab.txt` and `ROUTER-LICENSE.txt`, which carries the base model's Apache 2.0 notice and states the modification.
- [export_coreml.py](export_coreml.py) builds the Core ML program from the checkpoint, quantizes it to 4-bit blocks, compiles `intent-router-64.mlmodelc` and checks it on the benchmark: size at most 6 MB, agreement with the PyTorch model, macro F1 of at least 0.95, Cmd-T rarely sending a non-question to Ask, the Mini popup never taking over a strong local match, and warm latency. The lexical tier of each case comes from the extension's own scorer through [lexical-tiers.mjs](lexical-tiers.mjs). The command stops when a gate fails.

`out/launcher-ml/router-artifact` then holds the three files the memory distribution needs. Pass it to [build-distribution.py](../memory-helper/build-distribution.py) with `--router-artifact`. A new model changes the distribution's model descriptor, so review it as a new model generation ([memory helper notes](../memory-helper/README.md#model-inputs)).

## Static catalog

[gen_static_catalog.mjs](gen_static_catalog.mjs) embeds the launcher's built-in commands, settings pages and skills with the memory helper and writes [static-catalog.gen.json](../../apps/agent-extension/src/search/static-catalog.gen.json). Build a development distribution first, then run it:

```sh
sh scripts/memory-helper/check-development.sh PATH_TO_AUX_APP_OR_MODEL out/memory-test
node scripts/launcher-ml/gen_static_catalog.mjs out/memory-test
```

`--helper` picks another helper binary. Regenerating changes what the launcher matches, so treat the new file as a product change.

## Tests

```sh
python3 -IB scripts/launcher-ml/test_launcher_ml.py
```

They need only Python and Node.js 26: the benchmark matches its generator and keeps its mix, the lexical tiers come out as expected, a full dataset build is complete and leak-free, and the catalog entries build offline.
