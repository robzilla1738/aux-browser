# Manual checks

Checks a person runs by hand against a development build. Build one with [scripts/mac/build.py](../mac/README.md) and open it with `node scripts/aux.mjs --build $out`, beside an installed Aux if you have one (see [Open a development build](../mac/README.md#open-a-development-build)). Every page here is local and synthetic; serve this folder on loopback, for example:

```fish
python3 -m http.server --bind 127.0.0.1 --directory scripts/qa 8765
```

| Check | What it covers |
| --- | --- |
| [Extension import](#extension-import) | Importing Chrome, Firefox and Safari extensions |
| [Back after a restored composer](#back-after-a-restored-composer) | Leave-page guards and history after a restart |
| [Header drag](#header-drag) | Dragging the window by a page's empty header |
| [Command bar paste](command-bar-paste.md) | Pasting into the command bar while it starts |
| [Spaces](space-switcher.md) | Space selection, tab reveal and window stacks |

## Extension import

These are synthetic, unsigned examples. They contain no real accounts, browser data, third-party code or native binaries. Each run has its own random path on 127.0.0.1. The only requested API permission is storage, the three content scripts match exactly that path, and the server binds to a loopback port the OS chooses.

Create one fresh set and serve its matching test page:

```fish
set run (python3 scripts/qa/extension-import-fixtures.py build)
echo "$run"
python3 scripts/qa/extension-import-fixtures.py serve "$run"
```

1. In the development build, open the printed URL. All three rows read **Waiting**.
2. With the Aux extension importer, select the three inputs in the printed folder. Keep the packages and URL from the same run.

   | Input | Behaviour under test |
   | --- | --- |
   | `Chrome-QA.zip` | Manifest V3 at archive root, service worker and Chrome APIs |
   | `Firefox-QA.xpi` | Manifest V3 with Gecko metadata, `background.scripts`, `browser.runtime` messaging and `browser.storage.local` |
   | `Safari-QA.app` | Synthetic container with a nested Safari Web Extension, resources and Chrome APIs |

   The Safari input is a folder bundle for import only. Its extension is at `Contents/PlugIns/Safari-QA.appex`, whose `Contents/Info.plist` declares `com.apple.Safari.web-extension` and whose `Contents/Resources/manifest.json` names the web resources.
3. Reload the page. Each imported package shows **Passed** after a round trip to its own background worker and a storage write followed by a read. Reload again and each count goes up by one. A row that stays at **Waiting** means its script did not finish; **Failed** names the failing operation.
4. Open each extension's toolbar popup. It shows the family name, **Passed** and the same visit count; opening it leaves the count unchanged.
5. Press Control-C in the fixture terminal when finished. Serving the same folder again keeps the path and may pick a different port.

### The payloads on their own

`node scripts/qa/check-extension-import.mjs` loads the same payloads in headless Chromium, without Aux, to tell a broken test extension from an importer problem. It needs Playwright with its Chrome for Testing; when Playwright is outside this repository's module path, set `AUX_QA_PLAYWRIGHT` to its `playwright/index.mjs`. It makes its own run and profile, unpacks the archives, loads the Safari web resources directly and, in a private Firefox copy, turns the background script into a service worker. It checks messaging, storage across reloads and each popup, and leaves screenshots under `out/extension-import-qa/`. Import conversion, the native toolbar and app bundle selection still need the check above.

## Back after a restored composer

Open `restored-history.html` from the loopback server. Post only records a local event; it never sends a request.

1. Choose Compose, type a draft and click Post. Notifications shows, with the same document ID beside Sent and History traversal, and no new Unsaved guard entry.
2. Choose Compose again and quit and reopen the build with this tab active, leaving the server running. Type in the restored editor and click Post: the same result, with the new document ID issued on startup.
3. Go Forward, type, and try Reload, Close Tab and Open another document. Cancel each prompt: the draft stays. These are real attempts to leave the document, including the link to another document on the same host.

## Header drag

Open `web-header-drag.html` from the loopback server and follow the page. Dragging the empty blue header moves the window, before and after scrolling and zooming. Dragging across text, the link, the field, the white pad (which captures the pointer) and the paragraph leaves the window in place, and clicks, selection and typing still work.
