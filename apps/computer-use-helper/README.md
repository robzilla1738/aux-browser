# Aux Computer Use helper

The Mac helper handles Computer Use, Context Awareness and Slipstream for Aux. It owns the permission flow, status controls, overlays and voice interface. The browser's native daemon starts and verifies the helper. The standalone SDK can run independently in another application.

## Build and test without desktop access

Use an Apple silicon Mac running macOS 15 or later, Swift 6 tools and Python 3. SwiftPM uses the pinned [Computer Use SDK](../../packages/computer-use) included in this checkout.

Run the following from `apps/computer-use-helper`. The input check verifies the package manifest and library source hashes. The filtered tests exercise synthetic data.

```sh
python3 -B ../../scripts/check-sdk.py
swift build -c release --arch arm64
swift test --filter 'aFingerprintIgnores|theWindowIsPicked|croppedRetinaPixels|glideDurationGrows'
```

To assemble the unsigned helper app with the browser's brand assets, run `./build.sh`. The default output is `.build/app/Aux Computer Use.app`. The script replaces the bundle at the selected output location. The normal executable requires the daemon's launch handshake. This target alone cannot start the browser.

The separate `--rig` build serves controlled integration tests and must stay out of releases. The Python session test can show permission UI. Use a disposable test context for it.

## Integration

The SDK supplies Accessibility reads, fingerprints, action discovery and dispatch, scrolling, traversal, timing, cursor motion and image coordinate conversion. The helper retains the wire protocol, targeting rules, text verification, application exclusions, change observers, input, streams and AppKit lifecycle.

Rebuild the helper after SDK changes. Before a distribution build, verify that the approved SDK revision, helper executable and browser policy agree. Exercise permission denial, focus preservation, cancellation and Slipstream in a controlled signed installation.
