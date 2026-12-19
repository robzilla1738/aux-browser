import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO

/// How Double-Shift SnapShots triggers on modifier-only `.flagsChanged` events.
enum SnapShotTriggerMode: String, Equatable, CaseIterable {
    case bothShift
    case doubleTap
    case either
}

/// Pure Double-Shift modifier state machine. Recognizes holding both Shift keys (`NX_DEVICELSHIFTKEYMASK`
/// 0x0002 + `NX_DEVICERSHIFTKEYMASK` 0x0004) and/or a rapid Shift double-tap, rejecting Cmd/Opt/Ctrl and
/// preventing repeat triggers on key hold or within the cooldown window.
struct DoubleShiftDetector: Equatable {
    static let leftShiftMask: UInt = 0x0002   // NX_DEVICELSHIFTKEYMASK
    static let rightShiftMask: UInt = 0x0004  // NX_DEVICERSHIFTKEYMASK
    static let bothShiftMask: UInt = leftShiftMask | rightShiftMask
    static let shiftMask: UInt = NSEvent.ModifierFlags.shift.rawValue
    /// Rejects Cmd, Opt, or Ctrl (both device-independent and NX_DEVICE* masks).
    static let forbiddenModifiersMask: UInt =
        NSEvent.ModifierFlags([.command, .option, .control]).rawValue
        | 0x0001 | 0x2000 // NX_DEVICELCTLKEYMASK | NX_DEVICERCTLKEYMASK
        | 0x0008 | 0x0010 // NX_DEVICELCMDKEYMASK | NX_DEVICERCMDKEYMASK
        | 0x0020 | 0x0040 // NX_DEVICELALTKEYMASK | NX_DEVICERALTKEYMASK

    static let defaultCooldown: TimeInterval = 0.75
    static let defaultDoubleTapWindow: TimeInterval = 0.4
    static let defaultMaxTapHold: TimeInterval = 0.35

    var mode: SnapShotTriggerMode {
        didSet {
            if mode != oldValue { reset() }
        }
    }
    let cooldown: TimeInterval
    let doubleTapWindow: TimeInterval
    let maxTapHold: TimeInterval

    private var lastFiredAt: TimeInterval?
    private var bothShiftLatched = false
    private var poisoned = false
    private var shiftWasDown = false
    private var tapDownAt: TimeInterval?
    private var firstTapAt: TimeInterval?

    init(mode: SnapShotTriggerMode = .bothShift,
         cooldown: TimeInterval = defaultCooldown,
         doubleTapWindow: TimeInterval = defaultDoubleTapWindow,
         maxTapHold: TimeInterval = defaultMaxTapHold) {
        self.mode = mode
        self.cooldown = cooldown
        self.doubleTapWindow = doubleTapWindow
        self.maxTapHold = maxTapHold
    }

    mutating func reset() {
        bothShiftLatched = false
        poisoned = false
        shiftWasDown = false
        tapDownAt = nil
        firstTapAt = nil
    }

    mutating func handle(flags: NSEvent.ModifierFlags, at now: TimeInterval) -> Bool {
        handle(rawFlags: flags.rawValue, at: now)
    }

    mutating func handle(rawFlags: UInt, at now: TimeInterval) -> Bool {
        let hasForbidden = (rawFlags & Self.forbiddenModifiersMask) != 0
        let leftDown = (rawFlags & Self.leftShiftMask) != 0
        let rightDown = (rawFlags & Self.rightShiftMask) != 0
        let bothDown = leftDown && rightDown
        let anyShiftDown = leftDown || rightDown || (rawFlags & Self.shiftMask) != 0

        if hasForbidden {
            poisoned = true
            tapDownAt = nil
            firstTapAt = nil
            shiftWasDown = anyShiftDown
            if bothDown { bothShiftLatched = true }
            return false
        }

        if !anyShiftDown {
            let wasPoisoned = poisoned
            let wasLatched = bothShiftLatched
            let pendingTapDown = tapDownAt
            let wasShiftDown = shiftWasDown
            poisoned = false
            bothShiftLatched = false
            tapDownAt = nil
            shiftWasDown = false

            guard mode != .bothShift, wasShiftDown, !wasPoisoned, !wasLatched, let downAt = pendingTapDown else {
                if wasPoisoned || wasLatched { firstTapAt = nil }
                return false
            }
            guard now >= downAt, now - downAt <= maxTapHold else {
                firstTapAt = nil
                return false
            }
            if let previous = firstTapAt, now >= previous, now - previous <= doubleTapWindow {
                firstTapAt = nil
                return fireIfReady(at: now)
            }
            firstTapAt = now
            return false
        }

        let enteredShift = !shiftWasDown
        shiftWasDown = true

        if bothDown {
            tapDownAt = nil
            firstTapAt = nil
            let shouldFire = (mode == .bothShift || mode == .either) && !bothShiftLatched && !poisoned
            bothShiftLatched = true
            return shouldFire ? fireIfReady(at: now) : false
        }

        if enteredShift && !poisoned && !bothShiftLatched {
            tapDownAt = now
        }
        return false
    }

    private mutating func fireIfReady(at now: TimeInterval) -> Bool {
        if let lastFiredAt, now - lastFiredAt < cooldown { return false }
        lastFiredAt = now
        return true
    }
}

// MARK: - Command & Capture Configuration

struct SnapShotsConfig: Equatable {
    static let defaultAxTimeoutMs: Double = 1500

    var enabled: Bool
    var mode: SnapShotTriggerMode = .bothShift
    var axTimeoutMs: Double = defaultAxTimeoutMs
    var outputDir: String? = nil
    var includeAux: Bool = false

    static func parse(_ command: JSON) throws -> SnapShotsConfig {
        guard let enabled = SnapShotJSON.strictBool(command["enabled"]) else {
            throw HelperError.usage("snapshots requires boolean enabled")
        }
        let mode: SnapShotTriggerMode
        if let rawMode = command["mode"], !(rawMode is NSNull) {
            guard let text = rawMode as? String, let parsed = SnapShotTriggerMode(rawValue: text) else {
                throw HelperError.usage("snapshots mode must be bothShift, doubleTap, or either")
            }
            mode = parsed
        } else {
            mode = .bothShift
        }
        let axTimeoutMs = try SnapShotJSON.positiveDouble(command["axTimeoutMs"], name: "axTimeoutMs", defaultValue: defaultAxTimeoutMs)
        let outputDir = try SnapShotJSON.optionalNonEmptyString(command["outputDir"], name: "outputDir")
        let includeAux = try SnapShotJSON.optionalStrictBool(command["includeAux"], name: "includeAux", defaultValue: false)
        return SnapShotsConfig(enabled: enabled, mode: mode, axTimeoutMs: axTimeoutMs, outputDir: outputDir, includeAux: includeAux)
    }
}

struct SnapShotCaptureOptions: Equatable {
    var windowId: CGWindowID? = nil
    var pid: pid_t? = nil
    var axTimeoutMs: Double = SnapShotsConfig.defaultAxTimeoutMs
    var outputDir: String? = nil
    var includeAux: Bool = false

    var axTimeoutSeconds: TimeInterval { axTimeoutMs / 1000.0 }

    static func parse(_ payload: JSON) throws -> SnapShotCaptureOptions {
        let windowId = try SnapShotJSON.optionalPositiveInt(payload["windowId"], as: UInt32.self, name: "windowId")
        let pid = try SnapShotJSON.optionalPositiveInt(payload["pid"], as: Int32.self, name: "pid")
        let axTimeoutMs = try SnapShotJSON.positiveDouble(payload["axTimeoutMs"], name: "axTimeoutMs", defaultValue: SnapShotsConfig.defaultAxTimeoutMs)
        let outputDir = try SnapShotJSON.optionalNonEmptyString(payload["outputDir"], name: "outputDir")
        let includeAux = try SnapShotJSON.optionalStrictBool(payload["includeAux"], name: "includeAux", defaultValue: false)
        return SnapShotCaptureOptions(windowId: windowId, pid: pid, axTimeoutMs: axTimeoutMs, outputDir: outputDir, includeAux: includeAux)
    }
}

private enum SnapShotJSON {
    static func strictBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    static func optionalStrictBool(_ value: Any?, name: String, defaultValue: Bool) throws -> Bool {
        guard let value, !(value is NSNull) else { return defaultValue }
        guard let parsed = strictBool(value) else { throw HelperError.usage("\(name) must be a boolean") }
        return parsed
    }

    static func positiveDouble(_ value: Any?, name: String, defaultValue: Double) throws -> Double {
        guard let value, !(value is NSNull) else { return defaultValue }
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw HelperError.usage("\(name) must be a positive number")
        }
        let parsed = number.doubleValue
        guard parsed.isFinite, parsed > 0 else { throw HelperError.usage("\(name) must be a positive number") }
        return parsed
    }

    static func optionalPositiveInt<T: FixedWidthInteger>(_ value: Any?, as type: T.Type, name: String) throws -> T? {
        guard let value, !(value is NSNull) else { return nil }
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw HelperError.usage("\(name) must be a positive integer")
        }
        let raw = number.doubleValue
        guard raw.isFinite, raw >= 1, raw <= Double(T.max), raw.rounded() == raw else {
            throw HelperError.usage("\(name) must be a positive integer")
        }
        return T(raw)
    }

    static func optionalNonEmptyString(_ value: Any?, name: String) throws -> String? {
        guard let value, !(value is NSNull) else { return nil }
        guard let text = value as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw HelperError.usage("\(name) must be a non-empty string")
        }
        return text
    }
}

// MARK: - Window Selection, PNG Capture & Isolated AX Extraction

struct SnapShotAppInfo: Equatable {
    let bundleId: String
    let appName: String
    let isProhibited: Bool
}

struct SnapShotWindow: Equatable, Sendable {
    let windowId: CGWindowID
    let pid: pid_t
    let bundleId: String
    let appName: String
    let windowTitle: String
    let bounds: CGRect
}

struct SnapShotAXOutcome: Equatable, Sendable {
    let text: String?
    let truncated: String?
    let timedOut: Bool
    let windowTitle: String?
}

struct SnapShotResult: Equatable {
    let pngPath: String
    let appName: String
    let windowTitle: String
    let bundleId: String
    let pid: pid_t
    let windowId: CGWindowID
    let width: Int
    let height: Int
    let axTree: String?
    let axTruncated: String?
    let axTimedOut: Bool
    let capturedAtMs: Int64

    var json: JSON {
        var payload: JSON = [
            "pngPath": pngPath,
            "appName": appName,
            "windowTitle": windowTitle,
            "bundleId": bundleId,
            "pid": Int(pid),
            "windowId": Int(windowId),
            "width": width,
            "height": height,
            "axTree": axTree ?? NSNull(),
            "axTimedOut": axTimedOut,
            "capturedAtMs": capturedAtMs,
        ]
        if let axTruncated { payload["axTruncated"] = axTruncated }
        return payload
    }
}

enum SnapShots {
    static let helperBundleIds: Set<String> = [
        "dev.aux.browser.daemon.computer-use",
        "dev.aux.browser.computer-use",
        "dev.aux.rig.computer-use",
    ]
    static let excludedSystemSurfaces: Set<String> = CapturePolicy.systemSurfaces.union([
        "com.apple.WindowManager",
    ])
    private static let axQueue = DispatchQueue(label: "dev.aux.computer-use.snapshots.ax", qos: .userInitiated, attributes: .concurrent)

    static func capture(options: SnapShotCaptureOptions) throws -> JSON {
        try captureResult(options: options).json
    }

    static func captureResult(
        options: SnapShotCaptureOptions,
        resolveWindow: (SnapShotCaptureOptions) -> SnapShotWindow? = defaultResolveWindow,
        capturePNG: (SnapShotWindow, URL) throws -> (width: Int, height: Int) = defaultCapturePNG,
        extractAX: @escaping @Sendable (SnapShotWindow, Date) -> SnapShotAXOutcome = { extractLiveAX(window: $0, deadline: $1) },
        nowMsProvider: () -> Int64 = { Int64(nowMs()) }
    ) throws -> SnapShotResult {
        guard let window = resolveWindow(options) else {
            throw HelperError(code: "window-unavailable", message: "No active on-screen window available to snapshot.")
        }
        let url = try prepareOutputURL(outputDir: options.outputDir)
        let dimensions = try capturePNG(window, url)
        let ax = extractAXWithTimeout(timeout: options.axTimeoutSeconds) { deadline in
            extractAX(window, deadline)
        }
        let resolvedTitle = window.windowTitle.isEmpty ? (ax.windowTitle ?? "") : window.windowTitle
        return SnapShotResult(
            pngPath: url.path,
            appName: window.appName,
            windowTitle: resolvedTitle,
            bundleId: window.bundleId,
            pid: window.pid,
            windowId: window.windowId,
            width: dimensions.width,
            height: dimensions.height,
            axTree: ax.text,
            axTruncated: ax.truncated,
            axTimedOut: ax.timedOut,
            capturedAtMs: nowMsProvider()
        )
    }

    static func defaultAppInfo(pid: pid_t) -> SnapShotAppInfo? {
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { return nil }
        let bundleId = app.bundleIdentifier ?? ""
        return SnapShotAppInfo(bundleId: bundleId, appName: app.localizedName ?? bundleId,
                               isProhibited: app.activationPolicy == .prohibited)
    }

    static func defaultResolveWindow(options: SnapShotCaptureOptions) -> SnapShotWindow? {
        let entries = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        if let match = selectWindow(from: entries, options: options) { return match }
        if let windowId = options.windowId,
           let specific = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]] {
            return selectWindow(from: specific, options: options)
        }
        return nil
    }

    static func selectWindow(
        from entries: [[String: Any]],
        options: SnapShotCaptureOptions = SnapShotCaptureOptions(),
        currentPid: pid_t = getpid(),
        appInfo: (pid_t) -> SnapShotAppInfo? = defaultAppInfo
    ) -> SnapShotWindow? {
        let explicitTarget = options.windowId != nil || options.pid != nil
        let minWidth: CGFloat = options.windowId != nil ? 1 : 40
        let minHeight: CGFloat = options.windowId != nil ? 1 : 40

        for entry in entries {
            guard let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value, id > 0,
                  let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
                  pid != currentPid else { continue }
            if let wantedWindowId = options.windowId, id != wantedWindowId { continue }
            if let wantedPid = options.pid, pid != wantedPid { continue }
            if options.windowId == nil {
                guard (entry[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 else { continue }
                if let onScreen = entry[kCGWindowIsOnscreen as String] as? Bool, !onScreen { continue }
                if let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0 { continue }
            }
            guard let rawBounds = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: rawBounds as CFDictionary),
                  bounds.width.isFinite, bounds.height.isFinite,
                  bounds.width >= minWidth, bounds.height >= minHeight else { continue }

            guard let app = appInfo(pid) else { continue }
            if helperBundleIds.contains(app.bundleId) { continue }
            if !options.includeAux && CapturePolicy.browserSignalBundleIds.contains(app.bundleId) { continue }
            if !explicitTarget {
                if app.isProhibited || app.bundleId.isEmpty || excludedSystemSurfaces.contains(app.bundleId) { continue }
            }

            let ownerFallback = (entry[kCGWindowOwnerName as String] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let appName = app.appName.isEmpty ? (ownerFallback ?? app.bundleId) : app.appName
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            return SnapShotWindow(windowId: id, pid: pid, bundleId: app.bundleId, appName: appName, windowTitle: title, bounds: bounds)
        }
        return nil
    }

    static func prepareOutputURL(outputDir: String?) throws -> URL {
        let directory: URL
        if let outputDir {
            directory = URL(fileURLWithPath: (outputDir as NSString).expandingTildeInPath, isDirectory: true)
        } else {
            directory = FileManager.default.temporaryDirectory.appendingPathComponent("aux-snapshots", isDirectory: true)
        }
        var isDirectory: ObjCBool = false
        if FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
            guard isDirectory.boolValue else { throw HelperError.usage("outputDir must be a directory") }
        } else {
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
            } catch {
                throw HelperError.failed("Could not create snapshot directory: \(error.localizedDescription)")
            }
        }
        return directory.appendingPathComponent("snapshot-\(UUID().uuidString.lowercased()).png", isDirectory: false)
    }

    static func defaultCapturePNG(window: SnapShotWindow, to url: URL) throws -> (width: Int, height: Int) {
        let image: CGImage?
        let sckError: Error?
        do {
            image = try WindowCapture.grab(windowId: window.windowId, pid: window.pid, edge: WindowCapture.maxEdge)
            sckError = nil
        } catch {
            image = nil
            sckError = error
        }
        if let image {
            let data = try encodePNG(image)
            try writePrivateFile(data, to: url)
            return (image.width, image.height)
        }
        do {
            return try captureWithScreencapture(windowId: window.windowId, to: url)
        } catch {
            try? FileManager.default.removeItem(at: url)
            if !Permission.screenRecording.granted { throw WindowCapture.required }
            if let helperError = sckError as? HelperError { throw helperError }
            throw error
        }
    }

    static func encodePNG(_ image: CGImage) throws -> Data {
        let buffer = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(buffer, "public.png" as CFString, 1, nil) else {
            throw HelperError.failed("The snapshot PNG could not be encoded.")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw HelperError.failed("The snapshot PNG could not be encoded.")
        }
        return buffer as Data
    }

    static func writePrivateFile(_ data: Data, to url: URL) throws {
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw HelperError.failed("Could not create snapshot file: \(String(cString: strerror(errno)))")
        }
        _ = fchmod(fd, mode_t(0o600))
        var failed = false
        defer {
            close(fd)
            if failed { try? FileManager.default.removeItem(at: url) }
        }
        try data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < raw.count {
                let written = Darwin.write(fd, base + offset, raw.count - offset)
                if written < 0 {
                    if errno == EINTR { continue }
                    failed = true
                    throw HelperError.failed("Could not write snapshot file: \(String(cString: strerror(errno)))")
                }
                offset += written
            }
        }
    }

    static func captureWithScreencapture(windowId: CGWindowID, to url: URL, timeout: TimeInterval = WindowCapture.timeout) throws -> (width: Int, height: Int) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        process.arguments = ["-x", "-o", "-l", String(windowId), url.path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let stderr = Pipe()
        process.standardError = stderr
        defer { try? stderr.fileHandleForReading.close() }
        let finished = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in finished.signal() }
        do {
            try process.run()
        } catch {
            throw HelperError.failed("Could not run screencapture: \(error.localizedDescription)")
        }
        if finished.wait(timeout: .now() + timeout) != .success {
            process.terminate()
            _ = finished.wait(timeout: .now() + 1)
            try? FileManager.default.removeItem(at: url)
            throw HelperError(code: "timeout", message: "The window could not be captured in time.")
        }
        guard process.terminationStatus == 0 else {
            let detail = String(data: stderr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            try? FileManager.default.removeItem(at: url)
            throw HelperError(code: "capture-failed",
                              message: detail.isEmpty ? "screencapture failed with exit code \(process.terminationStatus)." : "screencapture failed: \(detail)")
        }
        guard chmod(url.path, mode_t(0o600)) == 0 else {
            let reason = String(cString: strerror(errno))
            try? FileManager.default.removeItem(at: url)
            throw HelperError.failed("Could not restrict snapshot file permissions: \(reason)")
        }
        guard let dimensions = pngDimensions(at: url) else {
            try? FileManager.default.removeItem(at: url)
            throw HelperError(code: "capture-failed", message: "screencapture did not produce a valid PNG.")
        }
        return dimensions
    }

    static func pngDimensions(at url: URL) -> (width: Int, height: Int)? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              width > 0, height > 0 else { return nil }
        return (width, height)
    }

    /// Runs `work` on an isolated background queue and returns within `timeout`; on timeout, falls back
    /// cleanly to PNG-only (`text: nil, timedOut: true`) so slow apps never stall capture.
    static func extractAXWithTimeout(timeout: TimeInterval,
                                     work: @escaping @Sendable (Date) -> SnapShotAXOutcome) -> SnapShotAXOutcome {
        final class Box: @unchecked Sendable { var outcome: SnapShotAXOutcome? }
        let box = Box()
        let done = DispatchSemaphore(value: 0)
        let deadline = Date().addingTimeInterval(timeout)
        axQueue.async {
            box.outcome = work(deadline)
            done.signal()
        }
        guard done.wait(timeout: .now() + timeout) == .success, let outcome = box.outcome else {
            return SnapShotAXOutcome(text: nil, truncated: nil, timedOut: true, windowTitle: nil)
        }
        return outcome
    }

    static func extractLiveAX(window: SnapShotWindow, deadline: Date) -> SnapShotAXOutcome {
        guard AXIsProcessTrusted() else {
            return SnapShotAXOutcome(text: nil, truncated: nil, timedOut: false, windowTitle: nil)
        }
        let remaining = deadline.timeIntervalSinceNow
        guard remaining > 0 else {
            return SnapShotAXOutcome(text: nil, truncated: nil, timedOut: true, windowTitle: nil)
        }
        let perCallTimeout = Float(min(0.25, max(0.05, remaining / 3)))
        guard let axWindow = resolveAXWindow(for: window, timeout: perCallTimeout, deadline: deadline) else {
            return SnapShotAXOutcome(text: nil, truncated: nil, timedOut: Date() >= deadline, windowTitle: nil)
        }
        let axTitle = AX.string(axWindow, kAXTitleAttribute)
        let tree = AX.tree(of: axWindow, deadline: deadline, messagingTimeout: perCallTimeout)
        let timedOut = tree.truncated == "time"
        if timedOut && tree.nodes <= 1 {
            return SnapShotAXOutcome(text: nil, truncated: nil, timedOut: true, windowTitle: axTitle)
        }
        return SnapShotAXOutcome(text: tree.text.isEmpty ? nil : tree.text,
                                 truncated: tree.truncated,
                                 timedOut: timedOut,
                                 windowTitle: axTitle)
    }

    private static func resolveAXWindow(for window: SnapShotWindow, timeout: Float, deadline: Date) -> AXUIElement? {
        let app = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(app, timeout)
        if let focused: AXUIElement = AX.attribute(app, kAXFocusedWindowAttribute) {
            AXUIElementSetMessagingTimeout(focused, timeout)
            if AXActions.windowId(of: focused) == window.windowId { return focused }
        }
        guard Date() < deadline else { return nil }
        let windows: [AXUIElement] = AX.attribute(app, kAXWindowsAttribute) ?? []
        for candidate in windows {
            guard Date() < deadline else { return nil }
            AXUIElementSetMessagingTimeout(candidate, timeout)
            if AXActions.windowId(of: candidate) == window.windowId { return candidate }
        }
        guard Date() < deadline else { return nil }
        var frames: [CGRect] = []
        frames.reserveCapacity(windows.count)
        for candidate in windows {
            guard Date() < deadline else { return nil }
            frames.append(AXActions.frame(of: candidate) ?? .null)
        }
        return AXActions.pick(frames, bounds: window.bounds).map { windows[$0] }
    }
}

// MARK: - Opt-In Modifier Watcher

/// Opt-in `.flagsChanged` watcher for Double-Shift SnapShots. Installs zero monitors until explicitly
/// enabled via the `snapshots` NDJSON command, never uses `CGEventTap`, and removes monitors on disable
/// or shutdown. Main thread only for configuration and event callbacks.
final class SnapShotsWatcher {
    typealias MonitorToken = Any
    typealias GlobalMonitorInstaller = (NSEvent.EventTypeMask, @escaping (NSEvent) -> Void) -> MonitorToken?
    typealias LocalMonitorInstaller = (NSEvent.EventTypeMask, @escaping (NSEvent) -> NSEvent?) -> MonitorToken?
    typealias MonitorRemover = (MonitorToken) -> Void

    private(set) var config = SnapShotsConfig(enabled: false)
    private var detector = DoubleShiftDetector()
    private var globalMonitor: MonitorToken?
    private var localMonitor: MonitorToken?
    private let captureQueue = DispatchQueue(label: "dev.aux.computer-use.snapshots", qos: .userInitiated)
    private let lock = NSLock()
    private var isCapturing = false
    private var generation: UInt64 = 0

    private let installGlobal: GlobalMonitorInstaller
    private let installLocal: LocalMonitorInstaller
    private let removeMonitor: MonitorRemover
    private let now: () -> TimeInterval
    private let performCapture: (SnapShotCaptureOptions) throws -> SnapShotResult
    private let emit: (JSON) -> Void

    var activeMonitorCount: Int { (globalMonitor == nil ? 0 : 1) + (localMonitor == nil ? 0 : 1) }

    init(installGlobal: @escaping GlobalMonitorInstaller = { NSEvent.addGlobalMonitorForEvents(matching: $0, handler: $1) },
         installLocal: @escaping LocalMonitorInstaller = { NSEvent.addLocalMonitorForEvents(matching: $0, handler: $1) },
         removeMonitor: @escaping MonitorRemover = { NSEvent.removeMonitor($0) },
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         performCapture: @escaping (SnapShotCaptureOptions) throws -> SnapShotResult = { try SnapShots.captureResult(options: $0) },
         emit: @escaping (JSON) -> Void = { Output.send("snapshot.captured", $0) }) {
        self.installGlobal = installGlobal
        self.installLocal = installLocal
        self.removeMonitor = removeMonitor
        self.now = now
        self.performCapture = performCapture
        self.emit = emit
    }

    deinit { disable() }

    func configure(_ next: SnapShotsConfig) {
        config = next
        detector.mode = next.mode
        if next.enabled {
            installMonitorsIfNeeded()
        } else {
            disable()
        }
    }

    func disable() {
        config.enabled = false
        detector.reset()
        lock.withLock { generation &+= 1 }
        if let monitor = globalMonitor { removeMonitor(monitor); globalMonitor = nil }
        if let monitor = localMonitor { removeMonitor(monitor); localMonitor = nil }
    }

    func handleFlagsChanged(_ rawFlags: UInt) {
        guard config.enabled, detector.handle(rawFlags: rawFlags, at: now()) else { return }
        triggerCapture()
    }

    private func installMonitorsIfNeeded() {
        if globalMonitor == nil {
            globalMonitor = installGlobal(.flagsChanged) { [weak self] event in
                self?.handleFlagsChanged(event.modifierFlags.rawValue)
            }
        }
        if localMonitor == nil {
            localMonitor = installLocal(.flagsChanged) { [weak self] event in
                self?.handleFlagsChanged(event.modifierFlags.rawValue)
                return event
            }
        }
    }

    private func triggerCapture() {
        let currentGeneration: UInt64? = lock.withLock {
            guard !isCapturing else { return nil }
            isCapturing = true
            return generation
        }
        guard let currentGeneration else { return }
        let options = SnapShotCaptureOptions(axTimeoutMs: config.axTimeoutMs, outputDir: config.outputDir, includeAux: config.includeAux)
        captureQueue.async { [weak self] in
            guard let self else { return }
            defer { self.lock.withLock { self.isCapturing = false } }
            do {
                let result = try self.performCapture(options)
                let stillActive = self.lock.withLock { self.generation == currentGeneration }
                if stillActive { self.emit(result.json) }
            } catch let error as HelperError {
                Output.log("snapshots: \(error.code): \(error.message)")
            } catch {
                Output.log("snapshots: \(error.localizedDescription)")
            }
        }
    }
}
