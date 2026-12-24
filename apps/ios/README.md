# Aux for iPhone and iPad

Open a chat on your Mac, browse in a Space or use a model on the device. The sample Mac works without a server, an account or a provider key.

## Build the app

Use Xcode 26 or newer, an iOS 26 or newer Simulator runtime and XcodeGen. Run the following from the repository root.

```sh
cd apps/ios
bash tools/check-app-inputs.sh
brew install xcodegen
xcodegen generate
open Aux.xcodeproj
```

Choose the **Aux** scheme and an iPhone or iPad Simulator, then press Run. On the connection screen, choose **Try a Sample Mac**. For a repeatable preview, add `-AuxSkipOnboarding YES -AuxRemoteDemo sample -AuxScreen code` to the Run arguments of a Debug build. The sample workspace uses fictional projects, chats and service responses.

Edit [project.yml](project.yml) and regenerate after changing target membership or build settings. The generated project, Info plists and entitlements stay local.

## Test

Run these from `apps/ios`. The command-line tools use Node.js 26. SwiftPM builds AuxKit on macOS 26 or newer.

```sh
swift test --package-path Packages/AuxKit
node --test tools/aux-link-dev-server/ tools/*.test.mjs
node tools/test-link.mjs
bash tools/check-service-roots.sh --release ../..
```

After generating the project, run the app tests.

```sh
xcodebuild test -scheme Aux -destination 'platform=iOS Simulator,name=iPhone 17' -parallel-testing-enabled NO CODE_SIGN_IDENTITY=-
```

Use the name of an installed simulator. The **Aux** scheme runs app unit tests. The separate **AuxUITests** scheme drives the interface. These tests use sample data and local web fixtures. GitHub builds the app, its extensions and both test bundles, but its shared simulators are too slow to run them, so run both suites on a Mac before a release and after changing the interface or the agent:

```sh
tools/simulator-tests.sh
```

It creates a new iPhone 17 and iPad Pro simulator, and an iPhone Duo when Xcode has its runtime, runs both schemes on each, including the `AgentBenchTests` timing benchmarks, and deletes the simulators. Name other devices as arguments. Compare the benchmarks' `[bench]` lines across changes. For layout changes, check narrow and wide screens, large text and both appearances.

On iPhone Duo the script runs the app tests and `DuoLayoutUITests`, which checks that the buttons beside its clock and camera are clear and answer a tap. The other interface tests expect an ordinary iPhone's screen. XCTest can neither fold nor turn this phone, so the class checks the position the simulator is in. After a layout change, open an iPhone Duo simulator and run it unfolded and folded, upright and on its side:

```sh
xcodebuild test -scheme AuxUITests -destination 'platform=iOS Simulator,name=iPhone Duo' -only-testing:AuxUITests/DuoLayoutUITests -parallel-testing-enabled NO CODE_SIGN_IDENTITY=-
```

The [local pairing test](tools/aux-link-dev-server/README.md) starts an isolated Swift client, fixture server and web page. The Remote Control integration suites for a paired Mac and the hosted Worker require their own test services. They skip when those services are absent. The default checks still exercise the local protocol, shared test vectors and service trust metadata.

## Project map

| Path | Purpose |
| --- | --- |
| `App/Aux` | SwiftUI app, WebKit browser, assistant and paired Mac workspace |
| `App/Shared` | App Intents, widgets and content shared with extensions |
| `Extensions` | Share sheet, Control Center, widgets and Live Activities |
| `Packages/AuxKit` | Models, service clients, Swift tests and reproducible fixtures |
| `tools` | Local development server, asset generators and contract checks |

The [pairing guide](docs/aux-link-v1.md) explains the two connection modes. Run `node tools/make-provider-fixtures.mjs` to rebuild the synthetic model responses. The [SwiftPM copies](Packages/AuxKit/Tests/AuxRemoteTests/Fixtures) of the desktop and CLI protocol vectors must match the canonical inputs checked by [shared-contract.test.mjs](tools/shared-contract.test.mjs).

## Signing and distribution

The default development namespace is `com.withaux.dev`. It keeps bundle identifiers, App Groups, background tasks and Keychain services separate from distributed builds. For a device build use your own reverse-DNS namespace, signing team, provisioning profiles and capabilities. Supply `AUX_NAMESPACE` and `DEVELOPMENT_TEAM` as build settings. All targets must use the same namespace. Push, App Groups and the default-browser entitlement require Apple provisioning. A Simulator build needs no developer account.

## Artwork and fonts

The app ships a full-bleed icon. The [icon script](tools/make-app-icon.sh) accepts an approved renderer supplied separately. The [canonical mark](../../assets/brand/arch-mark.svg) credits QuiverAI. Run `python3 tools/make-provider-icons.py` after installing the desktop extension’s pinned dependencies to regenerate the available provider sources. See the [asset notices](App/Aux/Resources/Fonts/ThirdPartyNotices.txt) and [font license](App/Aux/Resources/Fonts/Geist-OFL.txt). Integration names and logos identify their respective products.

## Optional local integration checks

After installing the desktop daemon’s pinned dependencies and running the Swift package tests, use `node tools/sealed-reconnect.mjs` to check update and terminal reconnection with a local peer and throwaway identities. It uses loopback networking and builds a Swift executable in the ignored `build` directory.

The simulator speed harness in [ios-metrics.mjs](tools/ios-metrics.mjs) requires a separate disposable simulator, a Debug app, the built desktop daemon and `axe`. It installs the app, changes simulator test state and clears simulated chat caches. Keep its reports and screenshots private. The standard CI jobs do not drive this harness.

## Optional Worker integration

The additional suites accept a separately supplied test Worker package. They depend on the service fixtures imported by [the service harness](tools/service-channel-harness.mts), a relay Worker, and the local daemon dependencies. Use a local test database and a test issuer. The default checks above do not need them.

- `node tools/remote-pq-mac-harness.mjs SERVICE_DIRECTORY OUTPUT_FILE` starts two synthetic Mac hosts. Set `AUX_PQ_E2E` to the output path when running `swift test --package-path Packages/AuxKit --filter RemotePqEndToEndTests`.
- From the service package, run its `tsx` with the absolute path of `tools/service-channel-harness.mts`, the service directory and a separate output file. Set `NODE_ENV=test`, `AUX_HOSTED_ACTIVE=true` and `AUX_TEST_ISSUER` to the service’s test issuer. Set `AUX_SERVICE_E2E` to the output path for `swift test --package-path Packages/AuxKit --filter RemoteServiceEndToEndTests`.

Use a fresh temporary directory for both outputs. Stop the local harness with Control-C after testing.

## Provider artwork

All 34 provider drawings are included. The build checks both Swift sources before compiling the app. No asset download or key is needed to build the app.

- [ProviderGlyphPaths.swift](App/Aux/Design/ProviderGlyphPaths.swift) contains 17 drawings from pinned LobeHub icons, desktop assets and two locally constructed utility symbols. It also orders the complete table. See the [bundled notices](App/Aux/Resources/Fonts/ThirdPartyNotices.txt).
- [ProviderGlyphSupplement.swift](App/Aux/Design/ProviderGlyphSupplement.swift) contains the other 17 monochrome drawings. These identify supported providers. The [third-party notes](../../THIRD_PARTY.md#ios-provider-marks) list known sources and applicable credits.

### Reproduce the provider table

From `apps/ios`, run `python3 tools/make-provider-icons.py` after installing
the extension's locked dependencies. Check the generated Swift diff and run
`bash tools/check-app-inputs.sh` before generating the Xcode project.
