import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import AuxComputerUse

private let lShift: UInt = NSEvent.ModifierFlags.shift.rawValue | DoubleShiftDetector.leftShiftMask
private let rShift: UInt = NSEvent.ModifierFlags.shift.rawValue | DoubleShiftDetector.rightShiftMask
private let bothShift: UInt = NSEvent.ModifierFlags.shift.rawValue | DoubleShiftDetector.bothShiftMask
private let cmdFlag: UInt = NSEvent.ModifierFlags.command.rawValue
private let capsFlag: UInt = NSEvent.ModifierFlags.capsLock.rawValue

// MARK: - DoubleShiftDetector

@Test func bothShiftChordFiresOncePerPressAndRespectsCooldown() {
    var detector = DoubleShiftDetector(mode: .bothShift, cooldown: 0.75)
    func feed(_ flags: UInt, at t: TimeInterval) -> Bool { detector.handle(rawFlags: flags, at: t) }

    // Left then Right fires once; holding or bouncing one shift does not re-fire.
    #expect(!feed(lShift, at: 0.00))
    #expect(feed(bothShift, at: 0.04))
    #expect(!feed(bothShift, at: 0.08), "holding must not repeat")
    #expect(!feed(lShift, at: 0.12))
    #expect(!feed(bothShift, at: 0.15), "re-pressing right shift while left is held must not re-fire")
    #expect(!feed(0, at: 0.20))

    // Pressing again inside cooldown is suppressed and latched even if held past cooldown.
    #expect(!feed(bothShift, at: 0.50), "within 0.75s cooldown")
    #expect(!feed(bothShift, at: 0.90), "still held from suppressed press")
    #expect(!feed(0, at: 0.95))

    // After full release and cooldown, Right then Left fires cleanly (including with Caps Lock on).
    #expect(!feed(capsFlag | rShift, at: 1.00))
    #expect(feed(capsFlag | bothShift, at: 1.03))
    #expect(!feed(capsFlag, at: 1.10))

    // Raw device-dependent masks alone (0x0002 | 0x0004) also match.
    #expect(feed(DoubleShiftDetector.bothShiftMask, at: 2.00))
}

@Test func bothShiftModeIgnoresRapidSingleShiftDoubleTap() {
    var detector = DoubleShiftDetector(mode: .bothShift)
    func feed(_ flags: UInt, at t: TimeInterval) -> Bool { detector.handle(rawFlags: flags, at: t) }
    #expect(!feed(lShift, at: 0.00))
    #expect(!feed(0, at: 0.05))
    #expect(!feed(lShift, at: 0.15))
    #expect(!feed(0, at: 0.20))
}

@Test(arguments: [
    NSEvent.ModifierFlags.command.rawValue,
    NSEvent.ModifierFlags.option.rawValue,
    NSEvent.ModifierFlags.control.rawValue,
    UInt(0x0008), // NX_DEVICELCMDKEYMASK
    UInt(0x0020), // NX_DEVICELALTKEYMASK
    UInt(0x0001), // NX_DEVICELCTLKEYMASK
])
func forbiddenModifiersRejectAndPoisonShiftChords(other: UInt) {
    var detector = DoubleShiftDetector(mode: .bothShift, cooldown: 0.5)
    func feed(_ flags: UInt, at t: TimeInterval) -> Bool { detector.handle(rawFlags: flags, at: t) }

    // Intervening modifier while holding shift poisons until all keys release.
    #expect(!feed(lShift, at: 0.00))
    #expect(!feed(lShift | other, at: 0.02))
    #expect(!feed(lShift, at: 0.04))
    #expect(!feed(bothShift, at: 0.06), "poisoned hold must not fire when right shift joins")
    #expect(!feed(0, at: 0.10))

    // Simultaneous forbidden + both shift, then releasing forbidden first, must not fire.
    #expect(!feed(bothShift | other, at: 0.20))
    #expect(!feed(bothShift, at: 0.22), "releasing Cmd/Opt/Ctrl while holding shifts must not fire")
    #expect(!feed(0, at: 0.25))

    // Clean chord after full release works again.
    #expect(feed(bothShift, at: 0.30))
}

@Test func doubleTapModeFiresOnRapidTapsAndRejectsSlowOrInterruptedTaps() {
    var detector = DoubleShiftDetector(mode: .doubleTap, cooldown: 0.75, doubleTapWindow: 0.4, maxTapHold: 0.35)
    func feed(_ flags: UInt, at t: TimeInterval) -> Bool { detector.handle(rawFlags: flags, at: t) }

    // Both shifts together must NOT fire in doubleTap mode.
    #expect(!feed(bothShift, at: 0.00))
    #expect(!feed(0, at: 0.05))

    // Rapid double tap (left then right) fires on second release.
    #expect(!feed(lShift, at: 0.20))
    #expect(!feed(0, at: 0.26))
    #expect(!feed(rShift, at: 0.38))
    #expect(feed(0, at: 0.44))

    // Cooldown suppresses an immediate follow-up double tap.
    #expect(!feed(lShift, at: 0.55))
    #expect(!feed(0, at: 0.60))
    #expect(!feed(lShift, at: 0.70))
    #expect(!feed(0, at: 0.75), "within 0.75s cooldown")

    // Intervening Cmd between taps cancels the first tap.
    #expect(!feed(lShift, at: 2.00))
    #expect(!feed(0, at: 2.05))
    #expect(!feed(cmdFlag, at: 2.10))
    #expect(!feed(0, at: 2.12))
    #expect(!feed(lShift, at: 2.18))
    #expect(!feed(0, at: 2.22), "first tap was cancelled by Cmd")

    // Holding shift longer than maxTapHold is not a tap.
    #expect(!feed(lShift, at: 3.00))
    #expect(!feed(0, at: 3.50), "0.50s hold exceeds 0.35s maxTapHold")
    #expect(!feed(lShift, at: 3.60))
    #expect(!feed(0, at: 3.65))

    // Taps spaced beyond doubleTapWindow start a fresh first tap; a third rapid tap completes it.
    #expect(!feed(lShift, at: 4.50))
    #expect(!feed(0, at: 4.55))
    #expect(!feed(lShift, at: 5.10))
    #expect(!feed(0, at: 5.15), "0.60s gap exceeds 0.40s window")
    #expect(!feed(lShift, at: 5.25))
    #expect(feed(0, at: 5.30), "rapid third tap pairs with the second")
}

@Test func eitherModeSupportsBothTriggersAndModeSwitchResetsTransientState() {
    var detector = DoubleShiftDetector(mode: .either, cooldown: 0.5)
    func feed(_ flags: UInt, at t: TimeInterval) -> Bool { detector.handle(rawFlags: flags, at: t) }

    // Both-shift fires immediately, and releasing it does not count as a tap.
    #expect(!feed(lShift, at: 0.00))
    #expect(feed(bothShift, at: 0.03))
    #expect(!feed(lShift, at: 0.06))
    #expect(!feed(0, at: 0.09))
    #expect(!feed(lShift, at: 0.15))
    #expect(!feed(0, at: 0.20), "chord release must not seed a double-tap")

    // Double-tap fires after cooldown.
    #expect(!feed(lShift, at: 1.00))
    #expect(!feed(0, at: 1.05))
    #expect(!feed(lShift, at: 1.15))
    #expect(feed(0, at: 1.20))

    // Switching mode clears any pending first tap while keeping cooldown intact.
    #expect(!feed(lShift, at: 2.00))
    #expect(!feed(0, at: 2.05))
    detector.mode = .doubleTap
    #expect(!feed(lShift, at: 2.12))
    #expect(!feed(0, at: 2.16), "first tap before mode switch was cleared")
    #expect(!feed(lShift, at: 2.24))
    #expect(feed(0, at: 2.28))

    // Switching to bothShift disables double-tap immediately.
    detector.mode = .bothShift
    #expect(!feed(lShift, at: 3.00))
    #expect(!feed(0, at: 3.05))
    #expect(!feed(lShift, at: 3.12))
    #expect(!feed(0, at: 3.16))
}

// MARK: - Window Selection & Exclusion Filtering

private func windowEntry(
    id: CGWindowID,
    pid: pid_t,
    layer: Int = 0,
    bounds: CGRect = CGRect(x: 100, y: 100, width: 800, height: 600),
    title: String = "Doc",
    ownerName: String = "App",
    onScreen: Bool = true,
    alpha: Double = 1.0
) -> [String: Any] {
    [
        kCGWindowNumber as String: NSNumber(value: id),
        kCGWindowOwnerPID as String: NSNumber(value: pid),
        kCGWindowLayer as String: NSNumber(value: layer),
        kCGWindowBounds as String: bounds.dictionaryRepresentation as NSDictionary,
        kCGWindowName as String: title,
        kCGWindowOwnerName as String: ownerName,
        kCGWindowIsOnscreen as String: onScreen,
        kCGWindowAlpha as String: NSNumber(value: alpha),
    ]
}

@Test func windowSelectionSkipsAuxSystemSurfacesHelperAndInvalidGeometry() {
    let apps: [pid_t: SnapShotAppInfo] = [
        10: SnapShotAppInfo(bundleId: "dev.aux.browser.daemon.computer-use", appName: "Aux Computer Use", isProhibited: false),
        11: SnapShotAppInfo(bundleId: "com.apple.Spotlight", appName: "Spotlight", isProhibited: false),
        12: SnapShotAppInfo(bundleId: "dev.aux.browser", appName: "Aux", isProhibited: false),
        13: SnapShotAppInfo(bundleId: "com.apple.WindowManager", appName: "WindowManager", isProhibited: false),
        14: SnapShotAppInfo(bundleId: "com.apple.dt.Xcode", appName: "Xcode", isProhibited: false),
        15: SnapShotAppInfo(bundleId: "com.apple.Notes", appName: "Notes", isProhibited: false),
        16: SnapShotAppInfo(bundleId: "com.example.daemon", appName: "BgAgent", isProhibited: true),
    ]
    let entries: [[String: Any]] = [
        windowEntry(id: 1, pid: 10, title: "Helper"),
        windowEntry(id: 2, pid: 11, title: "Spotlight"),
        windowEntry(id: 3, pid: 12, title: "Aux Browser"),
        windowEntry(id: 4, pid: 13, title: "Backdrop"),
        windowEntry(id: 5, pid: 14, layer: 3, title: "Floating Palette"),
        windowEntry(id: 6, pid: 14, bounds: CGRect(x: 0, y: 0, width: 12, height: 12), title: "Tiny Tracking"),
        windowEntry(id: 7, pid: 14, title: "Invisible Overlay", alpha: 0),
        windowEntry(id: 8, pid: 14, title: "Offscreen", onScreen: false),
        windowEntry(id: 9, pid: 16, title: "Prohibited Agent"),
        windowEntry(id: 10, pid: 14, title: "SnapShots.swift — Aux"),
        windowEntry(id: 11, pid: 15, title: "Shopping List"),
    ]

    let frontmost = SnapShots.selectWindow(from: entries, currentPid: 999, appInfo: { apps[$0] })
    #expect(frontmost?.windowId == 10)
    #expect(frontmost?.pid == 14)
    #expect(frontmost?.bundleId == "com.apple.dt.Xcode")
    #expect(frontmost?.appName == "Xcode")
    #expect(frontmost?.windowTitle == "SnapShots.swift — Aux")

    // includeAux allows Aux windows when Aux is frontmost.
    let withAux = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(includeAux: true), currentPid: 999, appInfo: { apps[$0] })
    #expect(withAux?.windowId == 3)
    #expect(withAux?.bundleId == "dev.aux.browser")

    // Explicit pid selects that process's frontmost valid layer-0 window.
    let byPid = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(pid: 15), currentPid: 999, appInfo: { apps[$0] })
    #expect(byPid?.windowId == 11)
    #expect(byPid?.appName == "Notes")

    // Explicit windowId selects even a non-zero layer or compact window, while still gating Aux on includeAux.
    let byWindowId = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(windowId: 5), currentPid: 999, appInfo: { apps[$0] })
    #expect(byWindowId?.windowId == 5)
    #expect(byWindowId?.windowTitle == "Floating Palette")

    let auxWindowBlocked = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(windowId: 3), currentPid: 999, appInfo: { apps[$0] })
    #expect(auxWindowBlocked == nil, "Aux remains excluded unless includeAux is true")

    let helperNeverSelected = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(windowId: 1, includeAux: true), currentPid: 999, appInfo: { apps[$0] })
    #expect(helperNeverSelected == nil, "helper windows are never snapshotted")

    // currentPid is always excluded even if bundleId is unrecognized.
    let selfSkipped = SnapShots.selectWindow(from: entries, options: SnapShotCaptureOptions(windowId: 10), currentPid: 14, appInfo: { apps[$0] })
    #expect(selfSkipped == nil)
}

// MARK: - AX Timeout PNG-Only Fallback & Payload Schema

private func makeTestPNG(width: Int = 8, height: Int = 6) throws -> Data {
    let context = try #require(CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    context.setFillColor(CGColor(red: 0.1, green: 0.4, blue: 0.9, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let image = try #require(context.makeImage())
    return try SnapShots.encodePNG(image)
}

@Test func slowAXExtractionTimesOutCleanlyAndFallsBackToPNGOnlyWith0600Permissions() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("aux-snapshots-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let pngData = try makeTestPNG(width: 24, height: 16)
    let target = SnapShotWindow(
        windowId: 4242, pid: 777, bundleId: "com.example.SlowApp",
        appName: "SlowApp", windowTitle: "Heavy Document",
        bounds: CGRect(x: 10, y: 20, width: 640, height: 480)
    )
    let started = ProcessInfo.processInfo.systemUptime
    let result = try SnapShots.captureResult(
        options: SnapShotCaptureOptions(axTimeoutMs: 70, outputDir: tempDir.path),
        resolveWindow: { _ in target },
        capturePNG: { _, url in
            try SnapShots.writePrivateFile(pngData, to: url)
            return (24, 16)
        },
        extractAX: { _, _ in
            Thread.sleep(forTimeInterval: 0.45)
            return SnapShotAXOutcome(text: "AXWindow title=\"Too Late\"", truncated: nil, timedOut: false, windowTitle: "Late Title")
        },
        nowMsProvider: { 1_765_000_000_123 }
    )
    let elapsed = ProcessInfo.processInfo.systemUptime - started

    #expect(elapsed < 0.30, "capture must not wait for the 450ms hung AX extraction (took \(elapsed)s)")
    #expect(result.axTimedOut == true)
    #expect(result.axTree == nil)
    #expect(result.axTruncated == nil)
    #expect(result.appName == "SlowApp")
    #expect(result.windowTitle == "Heavy Document")
    #expect(result.bundleId == "com.example.SlowApp")
    #expect(result.pid == 777)
    #expect(result.windowId == 4242)
    #expect(result.width == 24)
    #expect(result.height == 16)
    #expect(result.capturedAtMs == 1_765_000_000_123)
    #expect(result.pngPath.hasPrefix(tempDir.path))
    #expect(FileManager.default.fileExists(atPath: result.pngPath))

    // Verify 0600 file permissions and readable PNG header.
    let attrs = try FileManager.default.attributesOfItem(atPath: result.pngPath)
    let permissions = (attrs[.posixPermissions] as? NSNumber)?.intValue
    #expect(permissions == 0o600)
    let dims = SnapShots.pngDimensions(at: URL(fileURLWithPath: result.pngPath))
    #expect(dims?.width == 24 && dims?.height == 16)

    // Verify exact JSON payload schema.
    let json = result.json
    #expect(JSONSerialization.isValidJSONObject(json))
    let expectedKeys: Set<String> = [
        "pngPath", "appName", "windowTitle", "bundleId", "pid", "windowId",
        "width", "height", "axTree", "axTimedOut", "capturedAtMs",
    ]
    #expect(Set(json.keys) == expectedKeys)
    #expect(json["axTree"] is NSNull)
    #expect(json["axTimedOut"] as? Bool == true)
    #expect(json["axTruncated"] == nil)
}

@Test func fastAXExtractionPopulatesTreeTruncationAndEnrichesEmptyTitle() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("aux-snapshots-fast-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let pngData = try makeTestPNG(width: 12, height: 10)
    let target = SnapShotWindow(
        windowId: 88, pid: 55, bundleId: "com.apple.Terminal",
        appName: "Terminal", windowTitle: "",
        bounds: CGRect(x: 0, y: 0, width: 600, height: 400)
    )
    let result = try SnapShots.captureResult(
        options: SnapShotCaptureOptions(axTimeoutMs: 500, outputDir: tempDir.path),
        resolveWindow: { _ in target },
        capturePNG: { _, url in
            try SnapShots.writePrivateFile(pngData, to: url)
            return (12, 10)
        },
        extractAX: { _, _ in
            SnapShotAXOutcome(text: "AXWindow title=\"zsh\"\n  Hello world", truncated: "nodes", timedOut: false, windowTitle: "zsh — 80×24")
        },
        nowMsProvider: { 1_765_000_000_999 }
    )

    #expect(result.windowTitle == "zsh — 80×24", "AX window title fills in empty CGWindowName")
    #expect(result.axTree == "AXWindow title=\"zsh\"\n  Hello world")
    #expect(result.axTruncated == "nodes")
    #expect(result.axTimedOut == false)

    let encoded = try #require(Output.encode(result.json))
    let decoded = try #require(try JSONSerialization.jsonObject(with: encoded) as? JSON)
    #expect(decoded["axTree"] as? String == "AXWindow title=\"zsh\"\n  Hello world")
    #expect(decoded["axTruncated"] as? String == "nodes")
    #expect(decoded["axTimedOut"] as? Bool == false)
    #expect(decoded["capturedAtMs"] as? Int64 == 1_765_000_000_999)
}

// MARK: - Command Parsing & Watcher Lifecycle

@Test func snapshotsConfigAndCaptureOptionsParseAndValidateStrictly() throws {
    let defaults = try SnapShotsConfig.parse(["command": "snapshots", "enabled": true])
    #expect(defaults == SnapShotsConfig(enabled: true, mode: .bothShift, axTimeoutMs: 1500, outputDir: nil, includeAux: false))

    let custom = try SnapShotsConfig.parse([
        "command": "snapshots", "enabled": true, "mode": "either",
        "axTimeoutMs": 900, "outputDir": "/tmp/custom-snaps", "includeAux": true,
    ])
    #expect(custom == SnapShotsConfig(enabled: true, mode: .either, axTimeoutMs: 900, outputDir: "/tmp/custom-snaps", includeAux: true))

    let disabled = try SnapShotsConfig.parse(["command": "snapshots", "enabled": false, "mode": "doubleTap"])
    #expect(disabled.enabled == false && disabled.mode == .doubleTap)

    let invalidConfigs: [JSON] = [
        ["command": "snapshots"],
        ["command": "snapshots", "enabled": 1],
        ["command": "snapshots", "enabled": "true"],
        ["command": "snapshots", "enabled": true, "mode": "tripleShift"],
        ["command": "snapshots", "enabled": true, "mode": 42],
        ["command": "snapshots", "enabled": true, "axTimeoutMs": 0],
        ["command": "snapshots", "enabled": true, "axTimeoutMs": -10],
        ["command": "snapshots", "enabled": true, "axTimeoutMs": true],
        ["command": "snapshots", "enabled": true, "outputDir": "   "],
        ["command": "snapshots", "enabled": true, "includeAux": 1],
    ]
    for bad in invalidConfigs {
        #expect(throws: HelperError.self, "\(bad)") { _ = try SnapShotsConfig.parse(bad) }
    }

    let emptyOpts = try SnapShotCaptureOptions.parse([:])
    #expect(emptyOpts == SnapShotCaptureOptions(windowId: nil, pid: nil, axTimeoutMs: 1500, outputDir: nil, includeAux: false))

    let fullOpts = try SnapShotCaptureOptions.parse([
        "windowId": 1024, "pid": 512, "axTimeoutMs": 2000, "outputDir": "/tmp/s", "includeAux": true,
    ])
    #expect(fullOpts == SnapShotCaptureOptions(windowId: 1024, pid: 512, axTimeoutMs: 2000, outputDir: "/tmp/s", includeAux: true))

    let invalidOpts: [JSON] = [
        ["windowId": 0], ["windowId": -1], ["windowId": 1.5], ["windowId": true], ["windowId": "10"],
        ["pid": 0], ["pid": -5], ["pid": true],
        ["axTimeoutMs": 0], ["axTimeoutMs": -50], ["axTimeoutMs": false],
        ["outputDir": ""], ["outputDir": 9],
        ["includeAux": 1], ["includeAux": "yes"],
    ]
    for bad in invalidOpts {
        #expect(throws: HelperError.self, "\(bad)") { _ = try SnapShotCaptureOptions.parse(bad) }
    }
}

@Test func oneShotAndCommandsRegistryIncludeSnapshotCapture() throws {
    #expect(Commands.local.contains("snapshot.capture"))
    #expect(Commands.isKnown("snapshot.capture"))

    let bare = try OneShot.parse(["snapshot.capture"])
    #expect(bare.0 == "snapshot.capture" && bare.1.isEmpty)

    let withJSON = try OneShot.parse([
        "snapshot.capture", "--json", #"{"windowId":77,"pid":88,"axTimeoutMs":950,"includeAux":true}"#,
    ])
    #expect(withJSON.0 == "snapshot.capture")
    let parsed = try SnapShotCaptureOptions.parse(withJSON.1)
    #expect(parsed == SnapShotCaptureOptions(windowId: 77, pid: 88, axTimeoutMs: 950, outputDir: nil, includeAux: true))
}

@Test func snapshotsWatcherIsOptInRemovesMonitorsCleanlyAndEmitsOnDoubleShift() {
    var installedGlobal = 0
    var installedLocal = 0
    var removedTokens: [String] = []
    var globalMask: NSEvent.EventTypeMask?
    var localMask: NSEvent.EventTypeMask?
    var clock: TimeInterval = 10.0

    let emitted = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var emittedPayloads: [JSON] = []
    var capturedOptions: [SnapShotCaptureOptions] = []

    let fakeResult = SnapShotResult(
        pngPath: "/tmp/snapshot-test.png", appName: "Xcode", windowTitle: "Aux",
        bundleId: "com.apple.dt.Xcode", pid: 42, windowId: 99,
        width: 1200, height: 800, axTree: "AXWindow", axTruncated: nil,
        axTimedOut: false, capturedAtMs: 1_765_000_001_000
    )

    let watcher = SnapShotsWatcher(
        installGlobal: { mask, _ in
            installedGlobal += 1
            globalMask = mask
            return "global-\(installedGlobal)"
        },
        installLocal: { mask, _ in
            installedLocal += 1
            localMask = mask
            return "local-\(installedLocal)"
        },
        removeMonitor: { token in
            if let text = token as? String { removedTokens.append(text) }
        },
        now: { clock },
        performCapture: { options in
            lock.withLock { capturedOptions.append(options) }
            return fakeResult
        },
        emit: { payload in
            lock.withLock { emittedPayloads.append(payload) }
            emitted.signal()
        }
    )

    // Off by default: zero monitors installed, zero events handled.
    #expect(!watcher.config.enabled)
    #expect(watcher.activeMonitorCount == 0)
    #expect(installedGlobal == 0 && installedLocal == 0)
    watcher.handleFlagsChanged(bothShift)
    #expect(emitted.wait(timeout: .now() + 0.05) == .timedOut)

    // Enable: installs exactly one global and one local .flagsChanged monitor.
    watcher.configure(SnapShotsConfig(enabled: true, mode: .bothShift, axTimeoutMs: 900, outputDir: "/tmp/snap-dir"))
    #expect(watcher.activeMonitorCount == 2)
    #expect(installedGlobal == 1 && installedLocal == 1)
    #expect(globalMask == .flagsChanged && localMask == .flagsChanged)

    // Re-configuring while enabled updates settings without leaking duplicate monitors.
    watcher.configure(SnapShotsConfig(enabled: true, mode: .either, axTimeoutMs: 1100, outputDir: "/tmp/snap-dir-2"))
    #expect(watcher.activeMonitorCount == 2)
    #expect(installedGlobal == 1 && installedLocal == 1)

    // Double-shift triggers background capture and emits payload with active config.
    watcher.handleFlagsChanged(bothShift)
    #expect(emitted.wait(timeout: .now() + 2.0) == .success)
    let (payloads, opts) = lock.withLock { (emittedPayloads, capturedOptions) }
    #expect(payloads.count == 1)
    #expect(payloads.first?["pngPath"] as? String == "/tmp/snapshot-test.png")
    #expect(opts.first?.axTimeoutMs == 1100)
    #expect(opts.first?.outputDir == "/tmp/snap-dir-2")

    // Disabling removes both monitors cleanly and stops triggering.
    clock += 5.0
    watcher.disable()
    #expect(!watcher.config.enabled)
    #expect(watcher.activeMonitorCount == 0)
    #expect(removedTokens == ["global-1", "local-1"])
    watcher.handleFlagsChanged(0)
    watcher.handleFlagsChanged(bothShift)
    #expect(emitted.wait(timeout: .now() + 0.05) == .timedOut)
}

@Test func snapshotsWatcherSuppressesEmitWhenDisabledMidCaptureAndDropsOverlappingTrigger() {
    var clock: TimeInterval = 20.0
    let captureStarted = DispatchSemaphore(value: 0)
    let releaseCapture = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var captureCalls = 0
    var emittedCount = 0

    let fakeResult = SnapShotResult(
        pngPath: "/tmp/snapshot-mid.png", appName: "Notes", windowTitle: "Note",
        bundleId: "com.apple.Notes", pid: 43, windowId: 100,
        width: 800, height: 600, axTree: nil, axTruncated: nil,
        axTimedOut: true, capturedAtMs: 1_765_000_002_000
    )

    let watcher = SnapShotsWatcher(
        installGlobal: { _, _ in "g" },
        installLocal: { _, _ in "l" },
        removeMonitor: { _ in },
        now: { clock },
        performCapture: { _ in
            lock.withLock { captureCalls += 1 }
            captureStarted.signal()
            _ = releaseCapture.wait(timeout: .now() + 2.0)
            return fakeResult
        },
        emit: { _ in
            lock.withLock { emittedCount += 1 }
        }
    )

    watcher.configure(SnapShotsConfig(enabled: true))
    watcher.handleFlagsChanged(bothShift)
    #expect(captureStarted.wait(timeout: .now() + 2.0) == .success)

    // A second double-shift while the first capture is still in flight is dropped.
    clock += 2.0
    watcher.handleFlagsChanged(0)
    watcher.handleFlagsChanged(bothShift)

    // Disabling while the in-flight capture runs suppresses its emission when it completes.
    watcher.disable()
    releaseCapture.signal()
    Thread.sleep(forTimeInterval: 0.05)

    let (calls, emitted) = lock.withLock { (captureCalls, emittedCount) }
    #expect(calls == 1)
    #expect(emitted == 0)
}
