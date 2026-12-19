# Mac PDF module

The Node-API 8 module supports text extraction, merging, rotation, splitting, form inspection, rendering and form filling. The module tests run in Node. The signed desktop host separately verifies native images against the release policy.

## Build

Use an Apple silicon Mac, the macOS 27 SDK, depot_tools, Node 26 and Python 3.11 or newer. The PDF engine has its own Chromium revision. Use a separate source checkout from the browser. Sync these upstream inputs using the Chromium dependency tools.

| Component | Source |
| --- | --- |
| Chromium | [158.0.8127.37](https://chromium.googlesource.com/chromium/src/+/b8c2be851f62f6a394ec57955d7f31335d7cb6d4) |
| PDFium | [39f0ed4a](https://pdfium.googlesource.com/pdfium/+/39f0ed4a657e53ed743a16d10d77dec086a08e03) at `third_party/pdfium` |
| Node-API | [Node 26.5.0 source](https://nodejs.org/dist/v26.5.0/node-v26.5.0.tar.xz) |

Start in this module directory with `CHROMIUM_SRC` set to the absolute path of the synced PDF checkout. The preparation step checks both revisions, verifies the archive digest and extracts only the four headers and license. Use an unused output directory for the first build.

```sh
curl --fail --location https://nodejs.org/dist/v26.5.0/node-v26.5.0.tar.xz --output "$CHROMIUM_SRC/out-node-v26.5.0.tar.xz"
python3 -IB prepare.py "$CHROMIUM_SRC" "$CHROMIUM_SRC/out-node-v26.5.0.tar.xz"
"$CHROMIUM_SRC/buildtools/mac/gn" gen "$CHROMIUM_SRC/out/AuxPdf" --root="$CHROMIUM_SRC" --root-target="$PWD:aux_pdf" --fail-on-unused-args
autoninja -C "$CHROMIUM_SRC/out/AuxPdf" aux_pdf
env AUX_PDF_NODE="$CHROMIUM_SRC/out/AuxPdf/aux-pdf.node" node --test tests/document.test.mjs
```

Keep the [PDFium](licenses/PDFium.txt), [zlib](licenses/zlib.txt) and [Node.js](../daemon/native/owner/archives/NODE-LICENSE.txt) notices with their components. Review the licenses of linked engine dependencies before distributing a binary.
