# WebKit bridge for macOS

This module provides an optional WebKit view for an Apple silicon host on macOS 15 or later. The sole public symbol is `AuxWebKitV1`. The current function table is revision 3. Check the revision before reading any operation. The host owns routing, history, the parent view and verification of the bundled module.

## Local development

Use Xcode with a Clang that supports C23 `#embed`. The offline checks also require Python 3 and Node 26. From this directory, build into a new directory or an existing directory with no module at that path.

```fish
bash build.sh ./bridge-output --unsigned
```

The script compiles for arm64 and refuses to replace an existing module. The Apple linker includes its usual ad hoc signature. The production loader requires the distribution signature and the exact module hash sealed in the app. A development module cannot satisfy that contract.

## Offline checks

Use a ten-character Apple team identifier for the test host. The example uses a fictional team for a local run.

The following command creates a new private output directory, builds the module and a synthetic host, then checks the exported API, download decisions and media events. The test host can load a development image directly for the isolated ABI check. It also invokes the unchanged production loader and requires rejection before the image is mapped.

```fish
python3 -IB tests/offline.py ./bridge-check --team ABCDE12345
```

To compare a distribution version, point the following optional check at an isolated copy of its bundle. Only the original `Contents/Info.plist` and `Contents/Frameworks/AuxWebKit.dylib` are required. Use the same source revision for the embedded script checks. Set `AUX_SIGNING_TEAM` to the expected distributor team before running the command. The distribution verifier runs first. Both synthetic hosts then use the original recorded digest. Neither the app nor its browser executable runs.

```fish
python3 -IB tests/offline.py ./bridge-comparison --team "$AUX_SIGNING_TEAM" --signed-app /path/to/copied/Aux.app
```

The checks use synthetic responses and media elements. They open no windows, serve no traffic and read no profiles.

## Live checks

Navigation, persistent and private sessions, extension permissions, media and storage across restarts run in a synthetic AppKit host against a loopback fixture server. The host loads the bridge through the production loader, which admits only an Apple-issued signature for the host's team. These checks therefore need an Apple Development or Developer ID Application identity in your keychain and its team identifier. They sign a copy of a freshly built module and the probe host with it, and give each probe its own temporary home. Without such an identity they stop and say so.

```fish
python3 -IB tests/check.py ./bridge-live --identity "Apple Development: Your Name (ABCDE12345)" --team ABCDE12345
```

`tests/playback.py` takes the same arguments and plays and seeks the public EZDRM FairPlay demo stream. It reaches that demo's servers and shows one small window while it plays, so it runs only when you start it.

## Host integration

The bridge compiles against the browser's own `AuxWebKit.h` in the Chromium overlay, and hosts include `AuxWebKitLoader.h` rendered for the distributor's team from its identity template (`headers.py` writes it). Define `OFFICIAL_BUILD` for a release host, so the loader checks the team's Apple-issued signature; a development host checks only the bridge's identifier. Load the bundled image on a worker through `AuxWebKitLoader.h`. Keep the image resident to process exit. Use the API on the AppKit thread and destroy each pane before calling `prepare_shutdown`. Keep the main loop alive until its callback. The borrowed UTF-8 strings in media state expire on the next main loop iteration.

The host must assign distinct nonzero storage UUIDs to separate sign-in groups. A private UUID selects an ephemeral session while matching private panes are alive. Compatible extensions require macOS 15.4 or later. The host supplies a profile-specific extension catalog, and each media command targets a single document.
