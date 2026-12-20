<p align="center">
  <img src="assets/brand/Aux.iconset/icon_256x256.png" width="128" height="128" alt="Aux app icon">
</p>

<h1 align="center">Aux</h1>

<p align="center">One place for all the work you do: a fast Chromium browser for Apple silicon Macs, with the AI tools you already use.</p>

<p align="center">
  <a href="https://withaux.com/download"><img src="https://img.shields.io/github/v/release/robzilla1738/aux-browser?include_prereleases&label=download&color=5b3df5" alt="Latest release"></a>
  <a href="https://github.com/robzilla1738/aux-browser/actions/workflows/checks.yml"><img src="https://github.com/robzilla1738/aux-browser/actions/workflows/checks.yml/badge.svg?branch=main" alt="Browser checks"></a>
  <a href="https://github.com/robzilla1738/aux-browser/actions/workflows/ios.yml"><img src="https://github.com/robzilla1738/aux-browser/actions/workflows/ios.yml/badge.svg?branch=main" alt="iOS checks"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 license"></a>
  <img src="https://img.shields.io/badge/macOS-15%2B%20%C2%B7%20Apple%20silicon-black?logo=apple" alt="macOS 15 or later on Apple silicon">
</p>

<p align="center">
  <a href="https://withaux.com">Website</a> · <a href="https://withaux.com/download">Download</a> · <a href="https://withaux.com/docs">Docs</a> · <a href="docs/architecture.md">Architecture</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a>
</p>

Aux is a Chromium browser for Apple silicon Macs. Group tabs, pins and bookmarks into Spaces, work with an agent in the sidebar, and pick up a session from your iPhone or iPad. Connect a provider with your own API key or use a CLI you already have. Accounts and sync are optional.

## What you can build

This repository includes the browser extension, local daemon, Mac helper, iOS app and portable CLI. You can build the complete unsigned Mac app with one command, or any part on its own. Signing, notarization and the installer belong to the separate release process.

| Goal | Where to start |
| --- | --- |
| Build the sidebar and local agent | [Development setup](#development-setup) |
| Try the companion app with a sample Mac | [iPhone and iPad](apps/ios/README.md#build-the-app) |
| Test search, memory and launcher suggestions | [Memory tests](scripts/memory-helper/README.md) |
| Build the Mac helper, including Slipstream | [Computer Use helper](apps/computer-use-helper/README.md) |
| Embed Computer Use in another app | [Standalone SDK](https://github.com/robzilla1738/computer-use) |
| Build the native Mac CLI and test browser components | [Chromium integration](chromium/README.md) |
| Build the complete Mac app | [Mac app build](scripts/mac/README.md) |
| Build the native daemon libraries | [Node.js and Brotli](apps/daemon/native/owner/archives/README.md) |
| Build and test the PDF module | [PDFium and Node-API](apps/pdf-module/README.md) |
| Build the WebKit bridge and run the offline tests | [WebKit support](apps/webkit-support/README.md) |
| Build the agent’s command-line tools and recorder | [Agent runtime](scripts/runtime/README.md) |
| Connect to a paired Mac from a Linux terminal | [Portable CLI](apps/remote-cli/build-tools/README.md) |

## Development setup

The desktop runtime targets macOS 15 or later on Apple silicon. Install Node.js 26, pnpm 11.27.1, Python 3.11 or later and ripgrep. The pinned Zig toolchain for the terminal requires Rosetta.

Run these commands from the root of the checkout.

```sh
pnpm run setup
pnpm run build
pnpm test
```

Setup installs the locked dependencies for the root, daemon and extension. The first build downloads and verifies the terminal build inputs. Look for the outputs in `apps/agent-extension/dist` and `apps/daemon/dist`.

### Run the full development checks

Set `AUX_TEST_CHROME` to a Chrome for Testing executable or use the Playwright Chromium cache on macOS. `pnpm run test:ci` requires that browser and also runs the shared Swift tests and the desktop-to-phone protocol checks. Use macOS 26 or later and Swift 6.2 or later for the shared tests. The [iOS guide](apps/ios/README.md) covers Xcode, XcodeGen and simulator setup.

For the three tests that use the actual memory models, follow the [memory guide](scripts/memory-helper/README.md#run-the-integration-tests). You can use a verified release without installing Aux.

### Build the Mac helper

The helper uses the [Computer Use SDK](packages/computer-use) included in this checkout. Verify the SDK inputs before building.

```sh
python3 -B scripts/check-sdk.py
swift build -c release --package-path apps/computer-use-helper
```

See the [helper guide](apps/computer-use-helper/README.md) for synthetic tests and app bundle assembly.

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING](CONTRIBUTING.md) and [governance](GOVERNANCE.md).

## License

Original Aux contributions are licensed under [Apache 2.0](LICENSE). Third-party components retain their own terms. See [NOTICE](NOTICE) and [third-party credits](THIRD_PARTY.md). The Aux name and logo are not covered by the code license; see [TRADEMARKS](TRADEMARKS.md).
