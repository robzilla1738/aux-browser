import Compression
import Foundation

/// Unpacks a Chrome extension into a folder WebKit can load, adjusted to run inside an app.
///
/// Chrome extensions run their background as a service worker, and WebKit only gives service
/// workers to apps with Apple's default-browser entitlement. So the background is listed as an
/// event page instead, which every MV3 browser also accepts and which needs no service worker.
/// A small shim runs first to stand in for the few Chrome APIs WebKit doesn't have, so an
/// extension that touches one at startup still loads.
enum ExtensionPackage {
    enum Failure: Error { case archive, manifest }

    static let maxEntryCount = 10_000
    static let maxEntryBytes = 64 * 1024 * 1024
    static let maxTotalBytes = 256 * 1024 * 1024

    static func unpack(zip data: Data, to folder: URL) throws {
        let fileManager = FileManager.default
        try? fileManager.removeItem(at: folder)
        try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
        let root = folder.resolvingSymlinksInPath().standardizedFileURL
        var totalBytes = 0
        for entry in try entries(in: data) {
            if entry.name.hasSuffix("/") {
                let dirName = String(entry.name.dropLast())
                if !dirName.isEmpty {
                    _ = try safePath(dirName, in: root, allowRootSlash: false, failure: .archive)
                }
                continue
            }
            let (_, destination) = try safePath(entry.name, in: root, allowRootSlash: false, failure: .archive)
            guard entry.size >= 0, entry.size <= maxEntryBytes,
                  totalBytes <= maxTotalBytes - entry.size else { throw Failure.archive }
            totalBytes += entry.size
            let parent = destination.deletingLastPathComponent()
            try fileManager.createDirectory(at: parent, withIntermediateDirectories: true)
            guard isInside(parent.resolvingSymlinksInPath().standardizedFileURL, root: root, allowEqual: true) else {
                throw Failure.archive
            }
            let content = try entry.contents()
            guard content.count <= maxEntryBytes else { throw Failure.archive }
            try content.write(to: destination, options: .atomic)
        }
        try adaptBackground(in: folder)
    }

    /// Lists a service worker background as background scripts.
    static func adaptBackground(in folder: URL) throws {
        let root = folder.resolvingSymlinksInPath().standardizedFileURL
        let manifestURL = root.appending(path: "manifest.json")
        guard var manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: manifestURL)) as? [String: Any] else { throw Failure.manifest }
        guard var background = manifest["background"] as? [String: Any], let worker = background["service_worker"] as? String else { return }
        let (path, workerURL) = try safePath(worker, in: root, allowRootSlash: true, failure: .manifest)
        // Reject symlinks that resolve outside the staging directory.
        guard isInside(workerURL.resolvingSymlinksInPath().standardizedFileURL, root: root, allowEqual: false) else {
            throw Failure.manifest
        }
        var imports: [String] = []
        if background["type"] as? String != "module" {
            // A classic worker loads its other files with importScripts, which a page doesn't have,
            // so they're listed ahead of it and the shim makes importScripts a no-op.
            var visited: Set<String> = []
            try collectImports(of: path, entryPath: path, in: root, visited: &visited, ordered: &imports)
        }
        let shimURL = try safePath(shimName, in: root, allowRootSlash: false, failure: .manifest).url
        try Data(shim.utf8).write(to: shimURL, options: .atomic)
        var scripts = [shimName] + imports + [path]
        if background["type"] as? String == "module" {
            // WebKit doesn't run a module background's extra scripts first, so the worker imports the
            // shim itself. Imports evaluate in order, ahead of the rest of the module.
            let source = try String(contentsOf: workerURL, encoding: .utf8)
            try Data("import \"/\(shimName)\";\n\(source)".utf8).write(to: workerURL, options: .atomic)
            scripts = [path]
        }
        background.removeValue(forKey: "service_worker")
        background["scripts"] = scripts
        background["persistent"] = false
        manifest["background"] = background
        try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted]).write(to: manifestURL, options: .atomic)
    }

    private static func collectImports(of scriptPath: String, entryPath: String, in root: URL, visited: inout Set<String>, ordered: inout [String]) throws {
        guard visited.insert(scriptPath).inserted else { return }
        let (_, scriptURL) = try safePath(scriptPath, in: root, allowRootSlash: false, failure: .manifest)
        guard isInside(scriptURL.resolvingSymlinksInPath().standardizedFileURL, root: root, allowEqual: false),
              let source = try? String(contentsOf: scriptURL, encoding: .utf8) else { return }
        let directory = (scriptPath as NSString).deletingLastPathComponent
        for raw in imported(by: source) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let candidate = trimmed.hasPrefix("/")
                ? String(trimmed.dropFirst())
                : (directory.isEmpty ? trimmed : "\(directory)/\(trimmed)")
            guard let (resolved, _) = try? safePath(candidate, in: root, allowRootSlash: false, failure: .manifest) else {
                continue
            }
            guard resolved != entryPath else { continue }
            try collectImports(of: resolved, entryPath: entryPath, in: root, visited: &visited, ordered: &ordered)
            if !ordered.contains(resolved) { ordered.append(resolved) }
        }
    }

    /// Validates a path stays strictly inside `root`, rejecting traversal (`..`), backslashes, null bytes, and absolute escapes.
    static func safePath(_ raw: String, in root: URL, allowRootSlash: Bool, failure: Failure) throws -> (relative: String, url: URL) {
        guard !raw.isEmpty, !raw.contains("\0"), !raw.contains("\\"), !raw.contains("://") else { throw failure }
        let normalized: String
        if raw.hasPrefix("/") {
            guard allowRootSlash, !raw.hasPrefix("//") else { throw failure }
            normalized = String(raw.dropFirst())
        } else {
            normalized = raw
        }
        let segments = normalized.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty else { throw failure }
        var cleanSegments: [String] = []
        for segment in segments {
            guard !segment.isEmpty, segment != "..", segment != "." else { throw failure }
            cleanSegments.append(String(segment))
        }
        let relative = cleanSegments.joined(separator: "/")
        let canonicalRoot = root.resolvingSymlinksInPath().standardizedFileURL
        let destination = canonicalRoot.appending(path: relative).standardizedFileURL
        guard isInside(destination, root: canonicalRoot, allowEqual: false) else { throw failure }
        return (relative, destination)
    }

    private static func isInside(_ url: URL, root: URL, allowEqual: Bool) -> Bool {
        let rootPath = root.path(percentEncoded: false)
        let targetPath = url.path(percentEncoded: false)
        if allowEqual, targetPath == rootPath { return true }
        let prefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        return targetPath.hasPrefix(prefix)
    }

    static let shimName = "aux-worker-shim.js"

    private static let shim = """
        (() => {
          if (typeof self.importScripts !== "function") self.importScripts = () => {};
          if (!globalThis.clients) globalThis.clients = { matchAll: async () => [], claim: async () => {}, get: async () => undefined, openWindow: async () => null };
          if (typeof self.skipWaiting !== "function") self.skipWaiting = async () => {};
          const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; }, hasListeners() { return false; } });
          const none = async () => {};
          const setting = { get: async () => ({ value: false, levelOfControl: "not_controllable" }), set: none, clear: none, onChange: event() };
          const missing = {
            notifications: [["onClicked", "onClosed", "onButtonClicked", "onPermissionLevelChanged", "onShowSettings"],
              { create: async () => "", update: async () => false, clear: async () => true, getAll: async () => ({}), getPermissionLevel: async () => "denied" }],
            offscreen: [[], { createDocument: none, closeDocument: none, hasDocument: async () => false, Reason: {} }],
            idle: [["onStateChanged"], { queryState: async () => "active", setDetectionInterval() {} }],
            privacy: [[], { services: { passwordSavingEnabled: setting, autofillAddressEnabled: setting, autofillCreditCardEnabled: setting }, network: {}, websites: {} }],
            webNavigation: [["onCreatedNavigationTarget", "onHistoryStateUpdated", "onReferenceFragmentUpdated", "onTabReplaced"], {}],
            webRequest: [["onBeforeRequest", "onBeforeSendHeaders", "onSendHeaders", "onHeadersReceived", "onAuthRequired", "onResponseStarted", "onBeforeRedirect", "onCompleted", "onErrorOccurred"], {}],
            downloads: [["onCreated", "onChanged", "onErased"], { download: async () => 0, search: async () => [] }],
            management: [["onInstalled", "onUninstalled", "onEnabled", "onDisabled"], { getSelf: async () => ({ installType: "normal" }), getAll: async () => [] }],
            runtime: [["onSuspend", "onSuspendCanceled", "onMessageExternal", "onConnectExternal", "onUpdateAvailable"], { requestUpdateCheck: async () => ["no_update"], setUninstallURL: none }],
            tabs: [["onReplaced", "onHighlighted", "onZoomChange"], {}],
            windows: [["onCreated", "onRemoved", "onFocusChanged", "onBoundsChanged"], {}],
            permissions: [[], { addHostAccessRequest: none, removeHostAccessRequest: none }],
            action: [["onUserSettingsChanged"], { getUserSettings: async () => ({ isOnToolbar: true }) }],
            contextMenus: [["onClicked"], { create: () => 0, update: none, remove: none, removeAll: none }],
            storage: [[], { managed: { get: async () => ({}), getBytesInUse: async () => 0, onChanged: event() } }],
          };
          // WebKit can drop and recreate an API object that nothing holds, losing what was added to it.
          const keep = globalThis.__auxShimKeep = [];
          for (const api of new Set([globalThis.chrome, globalThis.browser])) {
            if (!api) continue;
            for (const [name, [events, functions]] of Object.entries(missing)) {
              try {
                const target = api[name] ?? (api[name] = {});
                keep.push(target);
                const fill = (key, value) => {
                  if (target[key] != null) return;
                  try { Object.defineProperty(target, key, { value, configurable: true, writable: true }); } catch { target[key] = value; }
                };
                for (const key of events) fill(key, event());
                for (const [key, value] of Object.entries(functions)) fill(key, value);
              } catch {}
            }
          }
        })();

        """

    /// Strips `//` and `/* ... */` comments outside string literals before scanning for `importScripts`.
    static func stripComments(from source: String) -> String {
        let chars = Array(source)
        var out: [Character] = []
        out.reserveCapacity(chars.count)
        var i = 0
        var quote: Character?
        while i < chars.count {
            let c = chars[i]
            if let q = quote {
                out.append(c)
                if c == "\\", i + 1 < chars.count {
                    i += 1
                    out.append(chars[i])
                } else if c == q {
                    quote = nil
                }
                i += 1
                continue
            }
            if c == "\"" || c == "'" || c == "`" {
                quote = c
                out.append(c)
                i += 1
                continue
            }
            if c == "/", i + 1 < chars.count {
                let next = chars[i + 1]
                if next == "/" {
                    i += 2
                    while i < chars.count, chars[i] != "\n" { i += 1 }
                    continue
                }
                if next == "*" {
                    i += 2
                    while i + 1 < chars.count, !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                    i = min(chars.count, i + 2)
                    out.append(" ")
                    continue
                }
            }
            out.append(c)
            i += 1
        }
        return String(out)
    }

    static func imported(by source: String) -> [String] {
        let stripped = stripComments(from: source)
        var names: [String] = []
        for call in stripped.matches(of: /\bimportScripts\s*\(([^)]*)\)/) {
            for literal in String(call.1).matches(of: /["']([^"']+\.js)["']/) {
                let name = String(literal.1)
                if !names.contains(name) { names.append(name) }
            }
        }
        return names
    }

    // MARK: ZIP

    struct Entry {
        let name: String
        let method: Int
        let compressed: Data
        let size: Int

        func contents() throws -> Data {
            guard size >= 0, size <= ExtensionPackage.maxEntryBytes else { throw Failure.archive }
            switch method {
            case 0:
                guard compressed.count == size else { throw Failure.archive }
                return compressed
            case 8:
                guard size > 0 else { return Data() }
                guard !compressed.isEmpty else { throw Failure.archive }
                var output = Data(count: size)
                let written = output.withUnsafeMutableBytes { out in
                    compressed.withUnsafeBytes { input in
                        guard let outBase = out.bindMemory(to: UInt8.self).baseAddress,
                              let inBase = input.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                        return compression_decode_buffer(
                            outBase, size,
                            inBase, compressed.count,
                            nil, COMPRESSION_ZLIB
                        )
                    }
                }
                guard written == size else { throw Failure.archive }
                return output
            default: throw Failure.archive
            }
        }
    }

    static func entries(in data: Data) throws -> [Entry] {
        let bytes = [UInt8](data)
        func u16(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 }
        func u32(_ at: Int) -> Int { u16(at) | u16(at + 2) << 16 }

        guard bytes.count >= 22 else { throw Failure.archive }
        var end = bytes.count - 22
        let floor = max(0, bytes.count - 22 - 65_535)
        while end >= floor, u32(end) != 0x0605_4B50 { end -= 1 }
        guard end >= floor else { throw Failure.archive }

        let count = u16(end + 10)
        guard count <= maxEntryCount else { throw Failure.archive }
        var cursor = u32(end + 16)
        var entries: [Entry] = []
        entries.reserveCapacity(count)
        var totalBytes = 0
        for _ in 0..<count {
            guard cursor >= 0, cursor <= bytes.count - 46, u32(cursor) == 0x0201_4B50 else { throw Failure.archive }
            let method = u16(cursor + 10)
            let compressedSize = u32(cursor + 20)
            let size = u32(cursor + 24)
            let nameLength = u16(cursor + 28)
            let extraLength = u16(cursor + 30)
            let commentLength = u16(cursor + 32)
            let local = u32(cursor + 42)
            guard size >= 0, size <= maxEntryBytes,
                  totalBytes <= maxTotalBytes - size,
                  compressedSize >= 0,
                  cursor + 46 + nameLength <= bytes.count else { throw Failure.archive }
            totalBytes += size
            let name = String(decoding: bytes[(cursor + 46)..<(cursor + 46 + nameLength)], as: UTF8.self)
            cursor += 46 + nameLength + extraLength + commentLength

            guard local >= 0, local <= bytes.count - 30, u32(local) == 0x0403_4B50 else { throw Failure.archive }
            let start = local + 30 + u16(local + 26) + u16(local + 28)
            guard start >= local + 30, start <= bytes.count, compressedSize <= bytes.count - start else { throw Failure.archive }
            entries.append(Entry(name: name, method: method, compressed: Data(bytes[start..<(start + compressedSize)]), size: size))
        }
        return entries
    }
}
