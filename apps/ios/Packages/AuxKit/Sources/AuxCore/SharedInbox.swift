import Foundation
import Synchronization

/// Something shared to Aux from another app: a link, a Safari page (with the text Safari read
/// from it), or a bit of text, plus what to do with it.
public struct SharedItem: Codable, Sendable, Hashable, Identifiable {
    public enum Action: String, Codable, Sendable {
        /// Start a chat about it.
        case ask
        /// Open the link in a new tab.
        case open
    }

    public var id: UUID
    public var action: Action
    public var url: URL?
    public var title: String?
    /// Text shared on its own, or the page's text when Safari shared it.
    public var text: String?
    public var selection: String?
    public var prompt: String?
    /// A caption supplied by the sharing app, not fetched page contents.
    public var sharedText: String?

    public init(id: UUID = UUID(), action: Action, url: URL? = nil, title: String? = nil, text: String? = nil, selection: String? = nil, prompt: String? = nil, sharedText: String? = nil) {
        self.id = id
        self.action = action
        self.url = url
        self.title = title
        self.text = text
        self.selection = selection
        self.prompt = prompt
        self.sharedText = sharedText
    }

    public static func webURL(in text: String) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
           let url = URL(string: trimmed), isWebURL(url) { return url }
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return nil }
        return detector.matches(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed))
            .compactMap(\.url).first(where: isWebURL)
    }

    private static func isWebURL(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "") && url.host()?.isEmpty == false
    }

    /// The page as chat context, when Safari handed over its text.
    public var page: PageContext? {
        guard let url, let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let picked = selection?.trimmingCharacters(in: .whitespacesAndNewlines)
        return PageContext(url: url, title: title ?? url.host() ?? "", text: text, selection: picked?.isEmpty == false ? picked : nil)
    }
}

/// The app group the share extension, the controls and the app pass things through.
public enum SharedInbox {
    public static let suite = "group.\(AuxIdentity.namespace).ios"
    static let itemsKey = "inbox.items"
    static let legacyURLsKey = "inbox.urls"
    static let routesKey = "inbox.routes"
    static let themeKey = "inbox.theme"

    public static var defaults: UserDefaults? { UserDefaults(suiteName: suite) }

    public static var directory: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: suite)?.appending(path: "SharedInbox", directoryHint: .isDirectory)
    }

    public static var routesDirectory: URL? {
        directory?.appending(path: "Routes", directoryHint: .isDirectory)
    }

    private static let sequenceLock = Mutex<UInt64>(0)

    private static func nextSequence() -> UInt64 {
        sequenceLock.withLock { value in
            value &+= 1
            return value
        }
    }

    private struct Entry: Codable {
        var savedAt: Date
        var sequence: UInt64?
        var item: SharedItem
    }

    private struct RouteEntry: Codable {
        var savedAt: Date
        var sequence: UInt64?
        var url: URL
    }

    public enum InboxError: LocalizedError {
        case unavailable
        public var errorDescription: String? { "Aux’s shared storage is unavailable. Please reopen Aux and try sharing again." }
    }

    public static func append(_ item: SharedItem, to directory: URL? = directory) throws {
        guard let directory else { throw InboxError.unavailable }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(Entry(savedAt: .now, sequence: nextSequence(), item: item))
        try data.write(to: directory.appending(path: "\(item.id.uuidString).json"), options: .atomic)
    }

    /// Everything waiting, oldest first, and clears it.
    public static func drain(from defaults: UserDefaults? = defaults, in directory: URL? = directory) throws -> [SharedItem] {
        guard let directory else { throw InboxError.unavailable }
        let entries: [Entry] = try drainFiles(in: directory)
            .sorted { ($0.savedAt, $0.sequence ?? 0) < ($1.savedAt, $1.sequence ?? 0) }
        let items = (defaults?.array(forKey: itemsKey) as? [Data] ?? []).compactMap { try? JSONDecoder().decode(SharedItem.self, from: $0) }
        let legacy = (defaults?.stringArray(forKey: legacyURLsKey) ?? []).compactMap(URL.init(string:)).map { SharedItem(action: .open, url: $0) }
        defaults?.removeObject(forKey: itemsKey)
        defaults?.removeObject(forKey: legacyURLsKey)
        return legacy + items + entries.map(\.item)
    }

    /// An `aux://` link for the app to follow the next time it's active.
    /// Writes an atomic per-route file in the App Group directory when available so extensions and the app never race on
    /// `UserDefaults`, falling back to `defaults` only when no shared directory exists.
    public static func appendRoute(_ url: URL, to defaults: UserDefaults? = defaults, in directory: URL? = routesDirectory) {
        if let directory {
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let data = try JSONEncoder().encode(RouteEntry(savedAt: .now, sequence: nextSequence(), url: url))
                try data.write(to: directory.appending(path: "\(UUID().uuidString).json"), options: .atomic)
                return
            } catch {}
        }
        guard let defaults else { return }
        defaults.set((defaults.stringArray(forKey: routesKey) ?? []) + [url.absoluteString], forKey: routesKey)
    }

    public static func drainRoutes(from defaults: UserDefaults? = defaults, in directory: URL? = routesDirectory) -> [URL] {
        let legacy = (defaults?.stringArray(forKey: routesKey) ?? []).compactMap(URL.init(string:))
        defaults?.removeObject(forKey: routesKey)
        let entries: [RouteEntry] = if let directory {
            ((try? drainFiles(in: directory)) ?? [])
                .sorted { ($0.savedAt, $0.sequence ?? 0) < ($1.savedAt, $1.sequence ?? 0) }
        } else {
            []
        }
        return legacy + entries.map(\.url)
    }

    /// Decodes and removes each `.json` file independently so a single unreadable or raced file never drops the others.
    private static func drainFiles<T: Decodable>(in directory: URL) throws -> [T] {
        guard FileManager.default.fileExists(atPath: directory.path(percentEncoded: false)) else { return [] }
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)
            .filter { $0.pathExtension == "json" }
        let decoder = JSONDecoder()
        var decoded: [T] = []
        for file in files {
            let data: Data
            do {
                data = try Data(contentsOf: file)
            } catch {
                // Leave transiently unreadable files on disk rather than deleting them.
                continue
            }
            let value: T
            do {
                value = try decoder.decode(T.self, from: data)
            } catch {
                // Permanently corrupt payload: remove so it never holds up future shares.
                try? FileManager.default.removeItem(at: file)
                continue
            }
            do {
                try FileManager.default.removeItem(at: file)
                decoded.append(value)
            } catch {
                // Either claimed by a concurrent drain (ENOENT) or couldn't be removed (still safe on disk).
                continue
            }
        }
        return decoded
    }

    /// The active Space's theme, so the share sheet wears the same colors as the app.
    public static func theme(in defaults: UserDefaults? = defaults) -> SpaceTheme? {
        guard let data = defaults?.data(forKey: themeKey) else { return nil }
        return try? JSONDecoder().decode(SpaceTheme.self, from: data)
    }

    public static func setTheme(_ theme: SpaceTheme, in defaults: UserDefaults? = defaults) {
        guard let defaults, let data = try? JSONEncoder().encode(theme), defaults.data(forKey: themeKey) != data else { return }
        defaults.set(data, forKey: themeKey)
    }
}
