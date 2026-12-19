# Performance checks

Harnesses that measure Aux's daemon and pages outside the browser, on throwaway homes in a temp folder. Nothing here opens Aux, touches an Aux state root or the Keychain, or leaves the machine: each daemon runs as its own process outside the native host ([daemon-host.mjs](daemon-host.mjs)) with an installation key made for the run, and looks for no agent CLIs, and the pages run in a guarded headless Chrome for Testing (`AUX_TEST_CHROME`, or Playwright's newest) whose requests to the daemon are answered by the harness.

Each takes this checkout's builds (`node apps/daemon/build.mjs`, and the pages built fresh) or an output folder of [scripts/mac/build.py](../mac/README.md) with `--build`, which supplies its `web/daemon` and the extension assembled in its `Aux.app`. Name a second build with `--baseline` to compare two.

| Script | Measures |
| --- | --- |
| `daemon-perf.mjs` | Cold start, memory, the pages' polled procedures, opening a 200-turn chat and idle CPU |
| `pages-perf.mjs` | Each page's code size, paints, interactive time, long tasks, heap and DOM, cold and warm |
| `budgets/chat-budgets.mjs` | Opening, typing in and streaming on a long chat, against `budgets/budgets.json`; exits 1 when a measure is over |
| `chat-search-audit.mjs` | The chat search query variants on an in-memory (or `--disk`) SQLite fixture |

```fish
node scripts/perf/daemon-perf.mjs --build $out --baseline $previous
node scripts/perf/pages-perf.mjs --build $out
node scripts/perf/budgets/chat-budgets.mjs --build $out
```

`node --test scripts/perf/budgets/chat-budgets.test.mjs` checks the budget arithmetic and `budgets.json`, and measures the chat against its budgets when Chrome for Testing and apps/daemon's build are present. Measure on a quiet machine; the baselines in `budgets.json` say how they were taken.
