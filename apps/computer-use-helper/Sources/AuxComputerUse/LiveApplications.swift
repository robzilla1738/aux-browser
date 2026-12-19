import AppKit
import Darwin

/// Look up an app without inspecting every window on the desktop. This includes hidden
/// apps, minimized windows and running apps that have no open documents.
enum LiveApplications {
    private struct DirectoryStamp: Equatable {
        let exists: Bool
        let sec: Int
        let nsec: Int
    }

    private enum CachedBundle {
        case invalid
        case valid(app: String, bundleId: String, path: String)
    }

    private struct RootCache {
        let stamp: DirectoryStamp
        let entriesByKey: [String: [String]]
        var bundles: [String: CachedBundle]
    }

    private static let cacheLock = NSLock()
    private static var rootCaches: [String: RootCache] = [:]

    static var defaultRoots: [String] {
        ["/Applications", "/System/Applications", "/System/Applications/Utilities",
         "/Applications/Utilities", "/System/Library/CoreServices/Applications",
         "/System/Library/CoreServices",
         FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
    }

    static func clearCache() {
        cacheLock.withLock { rootCaches.removeAll() }
    }

    static func key(_ name: String) -> String {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping.lowercased()
        return label.hasSuffix(".app") ? String(label.dropLast(4)) : label
    }

    static func matches(_ name: String, url: URL, localizedName: String?, bundleId: String) -> Bool {
        let wanted = key(name)
        guard !wanted.isEmpty else { return false }
        return wanted == key(url.lastPathComponent) || wanted == key(bundleId) ||
            localizedName.map { wanted == key($0) } == true
    }

    static func candidates(_ name: String) -> [JSON] {
        let workspace = NSWorkspace.shared
        let running: [JSON] = workspace.runningApplications.compactMap { app in
            guard !app.isTerminated, app.activationPolicy == .regular, let url = app.bundleURL,
                  let bundleId = app.bundleIdentifier,
                  matches(name, url: url, localizedName: app.localizedName, bundleId: bundleId) else { return nil }
            return ["app": app.localizedName ?? url.deletingPathExtension().lastPathComponent,
                    "path": url.path, "bundleId": bundleId, "pid": Int(app.processIdentifier)]
        }
        if !running.isEmpty { return running }
        return installedCandidates(name)
    }

    // Compare directory entries literally. A transcript never supplies a path or URL to open.
    static func installedCandidates(_ name: String, roots: [String] = defaultRoots) -> [JSON] {
        let wanted = key(name)
        guard !wanted.isEmpty else { return [] }
        let files = FileManager.default
        var found: [String: JSON] = [:]

        for root in roots {
            let stamp = directoryStamp(of: root)
            let matches: [String]
            if let cached = cacheLock.withLock({ rootCaches[root]?.stamp == stamp ? rootCaches[root]?.entriesByKey[wanted] ?? [] : nil }) {
                matches = cached
            } else {
                var byKey: [String: [String]] = [:]
                if stamp.exists {
                    for entry in (try? files.contentsOfDirectory(atPath: root)) ?? [] where entry.hasSuffix(".app") {
                        byKey[key(entry), default: []].append(entry)
                    }
                }
                cacheLock.withLock {
                    rootCaches[root] = RootCache(stamp: stamp, entriesByKey: byKey, bundles: [:])
                }
                matches = byKey[wanted] ?? []
            }

            for entry in matches {
                let resolved: CachedBundle
                if let cached = cacheLock.withLock({ rootCaches[root]?.stamp == stamp ? rootCaches[root]?.bundles[entry] : nil }) {
                    resolved = cached
                } else {
                    let url = URL(fileURLWithPath: root).appendingPathComponent(entry).resolvingSymlinksInPath()
                    if let bundle = Bundle(url: url), let bundleId = bundle.bundleIdentifier,
                       bundle.executableURL != nil {
                        resolved = .valid(app: String(entry.dropLast(4)), bundleId: bundleId, path: url.path)
                    } else {
                        resolved = .invalid
                    }
                    cacheLock.withLock {
                        if rootCaches[root]?.stamp == stamp {
                            rootCaches[root]?.bundles[entry] = resolved
                        }
                    }
                }
                if case .valid(let app, let bundleId, let path) = resolved {
                    found[path] = ["app": app, "bundleId": bundleId, "path": path]
                }
            }
        }
        // Fast LaunchServices bundle-ID resolution (<1ms, zero subprocesses) for default roots when directory scan had no hit.
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if found.isEmpty, roots == defaultRoots, trimmed.contains("."), !trimmed.contains("/"),
           let rawUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) {
            let url = rawUrl.resolvingSymlinksInPath()
            if let bundle = Bundle(url: url), let bundleId = bundle.bundleIdentifier, bundle.executableURL != nil {
                let app = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                    ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                    ?? url.deletingPathExtension().lastPathComponent
                found[url.path] = ["app": app, "bundleId": bundleId, "path": url.path]
            }
        }
        return Array(found.values)
    }

    private static func directoryStamp(of path: String) -> DirectoryStamp {
        var st = stat()
        guard stat(path, &st) == 0 else { return DirectoryStamp(exists: false, sec: 0, nsec: 0) }
        return DirectoryStamp(exists: true, sec: st.st_mtimespec.tv_sec, nsec: st.st_mtimespec.tv_nsec)
    }

    /// A regular window in this process. Activation can succeed with every document
    /// still in the Dock. Skip menus, the cursor and off-screen backing surfaces.
    static func visible(_ entry: JSON, pid: pid_t) -> Bool {
        guard entry[kCGWindowOwnerPID as String] as? Int32 == pid,
              entry[kCGWindowLayer as String] as? Int == 0,
              entry[kCGWindowIsOnscreen as String] as? Bool == true,
              let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
        return !frame.isEmpty
    }

    static func hasWindow(_ pid: pid_t) -> Bool {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON]
        return list?.contains { visible($0, pid: pid) } == true
    }

    /// Only for explicit switches. macOS may decline NSRunningApplication.activate
    /// from a background helper. Launch Services can still bring the existing app
    /// forward, including a hidden app or one with only minimized documents.
    static func reveal(_ app: NSRunningApplication) -> Bool {
        guard !app.isTerminated else { return false }
        let pid = app.processIdentifier
        if app.isHidden { app.unhide() }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
            _ = app.activate(options: [.activateAllWindows])
        }
        return verifySwitch(pid: pid, visible: { delay in
            visibleInFront(app, limit: delay)
        }, reopen: {
            guard let url = app.bundleURL, !app.isTerminated else { return nil }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            configuration.createsNewApplicationInstance = false
            let done = DispatchSemaphore(value: 0)
            var restored: NSRunningApplication?
            NSWorkspace.shared.openApplication(at: url, configuration: configuration) { opened, _ in
                restored = opened
                done.signal()
            }
            guard done.wait(timeout: .now() + 2) == .success,
                  restored?.bundleIdentifier == app.bundleIdentifier else { return nil }
            return restored?.processIdentifier
        })
    }

    static func verifySwitch(pid: pid_t, visible: (TimeInterval) -> Bool, reopen: () -> pid_t?) -> Bool {
        if visible(0.15) { return true }
        guard reopen() == pid else { return false }
        return visible(2)
    }

    private static func waitUntil(
        pid: pid_t,
        limit: TimeInterval,
        fallbackStep: TimeInterval = 0.004,
        predicate: () -> Bool
    ) -> Bool {
        if predicate() { return true }
        let signal = DispatchSemaphore(value: 0)
        let center = NSWorkspace.shared.notificationCenter
        let observer = center.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: nil
        ) { note in
            let activated = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if activated == nil || activated?.processIdentifier == pid {
                signal.signal()
            }
        }
        defer { center.removeObserver(observer) }

        let deadline = ProcessInfo.processInfo.systemUptime + limit
        while !predicate() {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            if remaining <= 0 { return false }
            let step = min(fallbackStep, remaining)
            if Thread.isMainThread {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(step))
            } else {
                _ = signal.wait(timeout: .now() + step)
            }
        }
        return true
    }

    static func visibleInFront(_ app: NSRunningApplication, limit: TimeInterval = 2) -> Bool {
        let pid = app.processIdentifier
        return waitUntil(pid: pid, limit: limit) {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && hasWindow(pid)
        }
    }
}
