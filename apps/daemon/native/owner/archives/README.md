# Native daemon libraries

Build the Apple silicon static libraries from the [Node.js 26.5.0 archive](https://nodejs.org/dist/v26.5.0/node-v26.5.0.tar.xz) and [Brotli 1.2.1 archive](https://github.com/google/brotli/archive/refs/tags/v1.2.1.tar.gz). The [recipe](inputs.json) pins both downloads, the Node configuration, the shared ABI headers and the patched sources. No app installation or cached library is required.

Use an Apple silicon Mac with Xcode 27, its command line tools, Python 3.14 and Python 3.11 or later as `python3`. Choose an unused output path with no spaces. Set `node_archive`, `brotli_archive` and `output` to the corresponding paths. From this directory run these commands.

```sh
python3 -IB test_inputs.py
python3 -IB build.py --node "$node_archive" --brotli "$brotli_archive" "$output"
```

The build uses Node’s static arm64 configuration. It explicitly matches the existing Node build's Temporal setting regardless of installed Rust tools. Node’s release target produces the stock archives and generated headers. The daemon uses the 35 Brotli source files selected by Node, compiled from the pinned Brotli update. The [Node patch](node.patch) changes the process launch hooks in Node.js and libuv. The OpenSSL build uses the existing daemon module directory configuration. Before producing a receipt the build checks all ten member inputs and verifies five compiled replacements inside the three affected archives.

The output includes 37 libraries, the Node tree, the patched sources and `archives/receipt.json`. The receipt describes this local build. Private release pins and deployment artifacts are separate. The [link driver](../link.py) checks the six shared headers in the Chromium source tree. The link driver also needs the signing team identifier. The [Mac app build](../../../../../scripts/mac/README.md) runs every step.

## Reproduce the Aux 833 runtime and memory tables

The [table generator](tables.py) checks the public archive digest and reads three JSON files without extracting or running the app. It verifies the generated headers against the reference hashes before writing anything. Supply an unused destination.

```sh
curl --fail --location https://withaux.com/downloads/Aux-1.0.0-833.zip --output Aux-1.0.0-833.zip
python3 -IB tables.py Aux-1.0.0-833.zip tables
```

The output directories are `tables/fixed-runtime` and `tables/memory-distribution`. Use them with the matching runtime and memory distribution only. A different build needs tables generated for its own payloads.

Keep all output outside Git. Preserve the [Node.js](NODE-LICENSE.txt), [libuv](LIBUV-LICENSE.txt), [musl](MUSL-COPYRIGHT.txt), [OpenSSL](OPENSSL-LICENSE.txt) and [Brotli](BROTLI-LICENSE.txt) notices.
