import AuxAI
import AuxCore
import Foundation
import ImageIO
import Synchronization

/// A tab on the phone. A tab is either a web page or a native "Browse for me" page.
struct SavedTab: Codable, Identifiable, Hashable {
    enum Kind: Codable, Hashable {
        case web(URL)
        case browse(query: String)
    }

    var id: UUID
    var spaceID: String
    var kind: Kind
    var title: String
    var lastActive: Date
    /// Private tabs are never written to disk, so they're gone when Aux quits.
    var isPrivate = false

    private enum CodingKeys: String, CodingKey { case id, spaceID, kind, title, lastActive }

    init(id: UUID = UUID(), spaceID: String, kind: Kind, title: String = "", lastActive: Date = .now, isPrivate: Bool = false) {
        self.id = id
        self.spaceID = spaceID
        self.kind = kind
        self.title = title
        self.lastActive = lastActive
        self.isPrivate = isPrivate
    }

    var url: URL? {
        if case .web(let url) = kind { return url }
        return nil
    }
}

struct HistoryItem: Codable, Hashable {
    var url: URL
    var title: String
    var visitedAt: Date

    var displayTitle: String {
        if !title.isEmpty { return title }
        let host = OmniboxInput.displayHost(url)
        guard let address = URLComponents(url: url, resolvingAgainstBaseURL: false), address.host != nil else { return host }
        let authority = address.port.map { "\(host):\($0)" } ?? host
        let path = address.path == "/" ? "" : address.path
        let query = address.percentEncodedQuery.map { "?\($0)" } ?? ""
        let fragment = address.percentEncodedFragment.map { "#\($0)" } ?? ""
        return authority + path + query + fragment
    }
}

/// A saved page. Bookmarks belong to the phone and show in every Space.
struct Bookmark: Codable, Identifiable, Hashable {
    var id = UUID()
    var url: URL
    var title: String
    var addedAt = Date.now
}

/// A chat with the agent that ran on the phone.
struct LocalChat: Codable, Identifiable, Hashable {
    var id: String
    var title: String
    var updatedAt: Date
    var messages: [ChatMessage]
    /// The exact model transcript, including tool results, so a follow-up continues the provider's cached prefix.
    var agentTurns: [AITurn]? = nil
    /// The project on this device the chat belongs to, if any.
    var projectID: String? = nil
}

/// A project on this device: a name for a set of chats that run here, and instructions every one of them follows.
struct LocalProject: Codable, Identifiable, Hashable {
    var id = UUID().uuidString
    var name: String
    var instructions = ""
    var createdAt = Date.now

    /// What the agent is told about the project in each of its chats.
    var prompt: String {
        let rules = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let named = "This chat is part of the project “\(name)” on this device."
        return rules.isEmpty ? named : "\(named) Follow the project's instructions:\n<project-instructions>\n\(rules)\n</project-instructions>"
    }
}

struct LocalState: Codable {
    var spaces: [LinkSpace]
    var pins: [LinkPin]
    var tabs: [SavedTab]
    var activeSpaceID: String
    var history: [HistoryItem]
    var chats: [LocalChat]
    /// Last state seen from the Mac, so the phone still shows it while the Mac is away.
    var macSnapshot: LinkSnapshot?
    var localAgent: AgentIdentity
    var siteOverrides: [String: SiteSettings]
    var bookmarks: [Bookmark] = []
    var routines: [Routine] = []
    var browseResults: [String: BrowseCheckpoint] = [:]
    /// This device's own look for a Space the Mac owns, by Space id; the Mac keeps its own.
    var themeOverrides: [String: SpaceTheme] = [:]
    var projects: [LocalProject] = []

    init(spaces: [LinkSpace], pins: [LinkPin], tabs: [SavedTab], activeSpaceID: String, history: [HistoryItem], chats: [LocalChat], macSnapshot: LinkSnapshot?, localAgent: AgentIdentity, siteOverrides: [String: SiteSettings], bookmarks: [Bookmark] = []) {
        self.spaces = spaces
        self.pins = pins
        self.tabs = tabs
        self.activeSpaceID = activeSpaceID
        self.history = history
        self.chats = chats
        self.macSnapshot = macSnapshot
        self.localAgent = localAgent
        self.siteOverrides = siteOverrides
        self.bookmarks = bookmarks
    }

    /// Fields added later are optional, so an update never throws away saved tabs and chats.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let spaces = c.readable(LinkSpace.self, forKey: .spaces).map { space in
            var space = space
            space.theme = space.theme.map(ThemePreset.upgraded)
            return space
        }
        // A file with no Space it can read isn't this app's state at all.
        guard !spaces.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .spaces, in: c, debugDescription: "No Space could be read.")
        }
        self.spaces = spaces
        pins = c.readable(LinkPin.self, forKey: .pins)
        tabs = c.readable(SavedTab.self, forKey: .tabs)
        history = c.readable(HistoryItem.self, forKey: .history)
        chats = c.readable(LocalChat.self, forKey: .chats)
        macSnapshot = try? c.decodeIfPresent(LinkSnapshot.self, forKey: .macSnapshot)
        activeSpaceID = spaces[0].id
        localAgent = (try? c.decodeIfPresent(AgentIdentity.self, forKey: .localAgent)) ?? .default
        siteOverrides = (try? c.decodeIfPresent([String: SiteSettings].self, forKey: .siteOverrides)) ?? [:]
        bookmarks = c.readable(Bookmark.self, forKey: .bookmarks)
        routines = c.readable(Routine.self, forKey: .routines)
        browseResults = (try? c.decodeIfPresent([String: BrowseCheckpoint].self, forKey: .browseResults)) ?? [:]
        themeOverrides = (try? c.decodeIfPresent([String: SpaceTheme].self, forKey: .themeOverrides)) ?? [:]
        projects = c.readable(LocalProject.self, forKey: .projects)
        restoreSelection(try? c.decodeIfPresent(String.self, forKey: .activeSpaceID))
    }

    mutating func restoreSelection(_ id: String?) {
        guard let id else { return }
        let knownSpaces = spaces + (macSnapshot?.spaces ?? [])
        guard knownSpaces.contains(where: { $0.id == id }) else { return }
        activeSpaceID = id
    }

    /// What gets saved: everything but private tabs.
    var persistable: LocalState {
        var copy = self
        copy.tabs.removeAll(where: \.isPrivate)
        return copy
    }

    static let initial: LocalState = {
        let personal = LinkSpace(id: "local-personal", name: "Personal", icon: "🌊", theme: ThemePreset.standard.theme, order: 0)
        let work = LinkSpace(id: "local-work", name: "Work", icon: "💼", theme: ThemePreset.named("Tide")!.theme, order: 1)
        let pins: [LinkPin] = [
            ("GitHub", "https://github.com"),
            ("Hacker News", "https://news.ycombinator.com"),
            ("YouTube", "https://www.youtube.com"),
            ("Wikipedia", "https://en.wikipedia.org"),
        ].enumerated().map { index, item in
            LinkPin(id: "pin-\(index)", spaceID: personal.id, title: item.0, url: URL(string: item.1)!, order: index)
        }
        return LocalState(
            spaces: [personal, work], pins: pins, tabs: [], activeSpaceID: personal.id,
            history: [], chats: [], macSnapshot: nil, localAgent: .default, siteOverrides: [:]
        )
    }()
}

struct SiteSettings: Codable, Hashable {
    var blockAds = true
    var blockTrackers = true
    var blockCookieBanners = true
    var desktopSite = false
    /// Optional so existing saved site settings decode without migration.
    var bypassContentBlockers: Bool?
    /// Set when the site has its own choice; otherwise it follows Dark Pages in Settings.
    var darkPage: Bool?
    /// Text Size for the site's pages; nil is 100%.
    var pageZoom: Double?
    /// Whether a tapped link to this site may open the site's app (a universal link). nil is yes, as in Safari;
    /// false keeps the site in Aux.
    var openInApps: Bool?
}

/// Writes app state to Application Support as JSON, coalescing bursts of changes.
@MainActor
final class StateStore {
    private let url: URL
    private var selectionKey: String { "\(url.lastPathComponent).pendingSpaceID" }
    // A Remote Control Space belongs to one account and Mac. It only becomes available
    // after the Mac tab cache loads, independently of the on-device state file.
    private var remoteSelectionKey: String { "\(url.lastPathComponent).remoteSpaceIDs" }
    var remoteSpaceIDs: [String: [String: String]] {
        get { UserDefaults.standard.dictionary(forKey: remoteSelectionKey) as? [String: [String: String]] ?? [:] }
        set {
            guard mayWrite else { return }
            if newValue.isEmpty { UserDefaults.standard.removeObject(forKey: remoteSelectionKey) }
            else { UserDefaults.standard.set(newValue, forKey: remoteSelectionKey) }
        }
    }
    private var selectedSpaceID: String?
    private var pending: Task<Void, Never>?
    /// One save at a time, in the order they were asked for.
    private let writes = DispatchQueue(label: "aux.ios.state", qos: .utility)
    /// False when the saved file is there but couldn't be read (the device is still locked, say): saving over it would
    /// replace everything it holds with a fresh start.
    private(set) var mayWrite = true
    /// True after a locked/unreadable initial read so the app retries loading once unlocked/active.
    private(set) var needsReload = false

    private enum Read: Sendable {
        case state(LocalState)
        case absent, locked, unreadable
    }

    // Decode while the model and its clients initialize. Never publish a placeholder Space.
    private var launchRead: (@MainActor () -> Read)?

    init(filename: String = "aux-state.json", preload: Bool = false) {
        let directory = URL.applicationSupportDirectory
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        url = directory.appending(path: filename)
        if preload {
            let source = url
            let queue = DispatchQueue(label: "aux.ios.launch", qos: .userInitiated)
            let result = Mutex<Read?>(nil)
            queue.async {
                let read = Self.read(source)
                result.withLock { $0 = read }
            }
            launchRead = { queue.sync { result.withLock { $0 } } ?? Self.read(source) }
        }
    }

    private nonisolated static func read(_ url: URL) -> Read {
        let data: Data
        do {
            data = try Data(contentsOf: url, options: .mappedIfSafe)
        } catch CocoaError.fileReadNoSuchFile {
            return .absent
        } catch {
            return .locked
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let state = try? decoder.decode(LocalState.self, from: data) else { return .unreadable }
        return .state(state)
    }

    func load() -> LocalState {
        let read = launchRead?() ?? Self.read(url)
        launchRead = nil
        needsReload = false
        switch read {
        case .state(let state): return restoringSelection(in: state)
        case .absent: return restoringSelection(in: .initial)
        case .locked:
            mayWrite = false
            needsReload = true
            return .initial
        case .unreadable: break
        }
        // A file that can't be read is kept beside the new one, so what it holds is never written over.
        let kept = url.deletingLastPathComponent().appending(path: "\(url.deletingPathExtension().lastPathComponent).unreadable-\(Int(Date.now.timeIntervalSince1970)).json")
        mayWrite = (try? FileManager.default.moveItem(at: url, to: kept)) != nil
        return .initial
    }

    private func restoringSelection(in saved: LocalState) -> LocalState {
        var state = saved
        state.restoreSelection(UserDefaults.standard.string(forKey: selectionKey))
        selectedSpaceID = state.activeSpaceID
        mayWrite = true
        return state
    }

    /// Retries loading persisted state once the device unlocks so `mayWrite` doesn't stay stuck `false` all session.
    func retryLoadIfNeeded() -> LocalState? {
        guard needsReload else { return nil }
        let reloaded = load()
        return needsReload ? nil : reloaded
    }

    /// Saves soon, off the main actor: the whole state, history and chats included, is too much to encode between frames.
    func save(_ state: LocalState) {
        pending?.cancel()
        guard mayWrite else { return }
        // A quick relaunch can beat the debounced save. Keep just the selection until the next flush.
        if selectedSpaceID != state.activeSpaceID {
            selectedSpaceID = state.activeSpaceID
            UserDefaults.standard.set(state.activeSpaceID, forKey: selectionKey)
        }
        pending = Task {
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, mayWrite else { return }
            let url = url
            writes.async { Self.write(state, to: url) }
        }
    }

    /// Saves now and waits for it, behind any save already under way, so the newest state is the one left on disk.
    func flush(_ state: LocalState) {
        pending?.cancel()
        guard mayWrite else { return }
        let url = url
        if writes.sync(execute: { Self.write(state, to: url) }) {
            selectedSpaceID = state.activeSpaceID
            UserDefaults.standard.removeObject(forKey: selectionKey)
        }
    }

    @discardableResult
    private nonisolated static func write(_ state: LocalState, to url: URL) -> Bool {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(state) else { return false }
        return (try? data.write(to: url, options: .atomic)) != nil
    }
}

/// Tab snapshots live in Caches so cards still show a picture after relaunch.
enum SnapshotCache {
    private static var directory: URL {
        let dir = URL.cachesDirectory.appending(path: "tab-snapshots-v2")
        if !FileManager.default.fileExists(atPath: dir.path()) {
            // v1 saved transparent areas as black.
            try? FileManager.default.removeItem(at: URL.cachesDirectory.appending(path: "tab-snapshots"))
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    static func url(for id: UUID) -> URL { directory.appending(path: "\(id.uuidString).jpg") }

    static func read(_ id: UUID) async -> CGImage? {
        await Task.detached(priority: .utility) {
            guard let source = CGImageSourceCreateWithURL(url(for: id) as CFURL, nil) else { return nil }
            return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        }.value
    }

    static func store(_ data: Data, for id: UUID) {
        try? data.write(to: url(for: id), options: .atomic)
    }

    static func remove(_ id: UUID) {
        try? FileManager.default.removeItem(at: url(for: id))
    }
}

private extension KeyedDecodingContainer {
    /// The elements that still decode, so one tab, chat or routine an update can't read never costs the rest.
    func readable<T: Decodable>(_ type: T.Type, forKey key: Key) -> [T] {
        guard var list = try? nestedUnkeyedContainer(forKey: key) else { return [] }
        var items: [T] = []
        while !list.isAtEnd {
            if let item = try? list.decode(T.self) {
                items.append(item)
            } else if (try? list.decode(Unreadable.self)) == nil {
                break
            }
        }
        return items
    }
}

/// Stands in for an element that didn't decode, to step past it.
private struct Unreadable: Decodable {}
