import Foundation

/// A Chromium bookmark root owned by a Space on the Mac.
/// The bookmark-home Space holds `bar`, `other`, and `mobile`; every other Space holds `space`.
public enum RemoteBookmarkRoot: String, Codable, Sendable, Hashable, CaseIterable {
    case bar, other, mobile, space

    public var title: String {
        switch self {
        case .bar: "Bookmarks Bar"
        case .other: "Other Bookmarks"
        case .mobile: "Mobile Bookmarks"
        case .space: "Space Bookmarks"
        }
    }
}

/// One bookmark link or nested folder inside a Mac Space.
public struct RemoteBookmarkNode: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable, Hashable {
        case url, folder
    }

    public var id: String
    public var kind: Kind
    public var root: RemoteBookmarkRoot
    public var parentID: String?
    public var title: String
    public var url: URL?
    public var children: [RemoteBookmarkNode]
    /// True when backed by canonical Chromium UUIDs from `remoteControl.bookmarks`; false on read-only `spaces.export` fallback.
    public var isEditable: Bool

    public init(id: String, kind: Kind, root: RemoteBookmarkRoot, parentID: String? = nil, title: String,
                url: URL? = nil, children: [RemoteBookmarkNode] = [], isEditable: Bool = true) {
        self.id = id
        self.kind = kind
        self.root = root
        self.parentID = parentID
        self.title = title
        self.url = url
        self.children = children
        self.isEditable = isEditable
    }

    public var isFolder: Bool { kind == .folder }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if kind == .folder { return "Untitled Folder" }
        return url?.host() ?? url?.absoluteString ?? "Bookmark"
    }

    /// Number of leaf URL bookmarks contained in this node (1 for a URL bookmark, recursive leaf count for a folder).
    public var bookmarkCount: Int {
        switch kind {
        case .url: 1
        case .folder: children.reduce(0) { $0 + $1.bookmarkCount }
        }
    }

    /// Direct and nested URL items, preserving order and folder breadcrumb path.
    func flattened(spaceID: String, spaceName: String, spaceIcon: String, path: [String]) -> [RemoteBookmarkItem] {
        switch kind {
        case .url:
            guard let url else { return [] }
            return [RemoteBookmarkItem(
                id: "\(spaceID):\(id)",
                nodeID: id,
                spaceID: spaceID,
                spaceName: spaceName,
                spaceIcon: spaceIcon,
                root: root,
                folderPath: path,
                title: displayTitle,
                url: url,
                isEditable: isEditable,
                node: self
            )]
        case .folder:
            let nextPath = path + [displayTitle]
            return children.flatMap { $0.flattened(spaceID: spaceID, spaceName: spaceName, spaceIcon: spaceIcon, path: nextPath) }
        }
    }

    /// Finds a descendant folder by canonical ID so open drill-down views stay live across refreshes.
    public func folder(id targetID: String) -> RemoteBookmarkNode? {
        guard kind == .folder else { return nil }
        if id == targetID { return self }
        for child in children where child.isFolder {
            if let match = child.folder(id: targetID) { return match }
        }
        return nil
    }
}

/// Maps Mac Space `glyph:<key>` identifiers and custom emoji strings to iOS SF Symbols or emoji.
public enum RemoteSpaceGlyph {
    /// SF Symbol name when a Mac Space uses a built-in `glyph:<key>` icon (`aux_space_glyph_mac.mm`).
    public static func symbolName(for icon: String) -> String? {
        guard icon.hasPrefix("glyph:") else { return nil }
        return glyphSymbols[String(icon.dropFirst(6))]
    }

    /// Emoji icon when a Mac Space uses a custom emoji instead of a built-in glyph or placeholder dot.
    public static func emoji(for icon: String) -> String? {
        let trimmed = icon.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "◉", !trimmed.hasPrefix("glyph:") else { return nil }
        return trimmed
    }

    private static let glyphSymbols: [String: String] = [
        "sun": "sun.max", "moon": "moon", "cloud": "cloud.fill", "bolt": "bolt",
        "heart": "heart", "flame": "flame", "star": "star", "magic": "wand.and.stars",
        "like": "hand.thumbsup.fill", "diamond": "diamond.fill", "book": "book",
        "journal": "book.closed.fill", "hourglass": "hourglass", "clock": "clock.fill",
        "smile": "face.smiling.inverse", "gamepad": "gamecontroller.fill", "lock": "lock.fill",
        "location": "mappin.circle.fill", "pin": "pin.fill", "tag": "tag.fill",
        "flag": "flag.fill", "work": "briefcase", "suitcase": "suitcase.fill",
        "banknote": "banknote.fill", "telescope": "scope", "trophy": "trophy.fill",
        "launch": "paperplane.fill", "ticket": "ticket.fill", "camera": "camera",
        "folder": "folder", "bookmark": "bookmark.fill", "pencil": "pencil",
        "pen": "pencil.tip", "art": "paintbrush", "palette": "paintpalette.fill",
        "contrast": "circle.lefthalf.filled", "atom": "atom", "audio": "headphones",
        "bell": "bell.fill", "mail": "envelope", "chart": "chart.bar.fill",
        "circle": "circle.fill", "square": "square.fill", "gear": "gearshape.fill",
        "pointer": "cursorarrow", "terminal": "terminal", "chat": "bubble.left",
        "home": "house", "company": "building.2", "person": "person",
        "people": "person.2", "globe": "globe", "school": "graduationcap",
        "code": "chevron.left.forwardslash.chevron.right", "science": "flask",
        "idea": "lightbulb", "notes": "doc.text", "calendar": "calendar",
        "finance": "chart.line.uptrend.xyaxis", "money": "dollarsign.circle",
        "cart": "cart", "gift": "gift", "music": "music.note", "movies": "film",
        "games": "gamecontroller", "travel": "airplane", "car": "car",
        "outdoors": "mountain.2", "leaf": "leaf", "sparkles": "sparkles",
        "coffee": "cup.and.saucer", "food": "fork.knife", "fitness": "dumbbell",
        "pets": "pawprint", "tools": "hammer",
    ]
}

/// One Space on the Mac with its bookmark trees.
public struct RemoteBookmarkSpace: Codable, Sendable, Hashable, Identifiable {
    /// A top-level row rendered under a Space in the Bookmarks list.
    public enum DisplayEntry: Sendable, Hashable, Identifiable {
        case node(RemoteBookmarkNode)
        case rootFolder(root: RemoteBookmarkRoot, children: [RemoteBookmarkNode])

        public var id: String {
            switch self {
            case .node(let node): "node:\(node.id)"
            case .rootFolder(let root, _): "root:\(root.rawValue)"
            }
        }
    }

    public var id: String
    public var name: String
    public var icon: String
    public var isolated: Bool
    public var sync: Bool
    /// False when an isolated Space's profile was not loaded on the Mac and no prior settled snapshot was cached.
    public var complete: Bool
    public var bookmarkHome: Bool
    public var bar: [RemoteBookmarkNode]
    public var other: [RemoteBookmarkNode]
    public var mobile: [RemoteBookmarkNode]
    public var space: [RemoteBookmarkNode]

    public init(id: String, name: String, icon: String = "", isolated: Bool = false, sync: Bool = true,
                complete: Bool = true, bookmarkHome: Bool = false,
                bar: [RemoteBookmarkNode] = [], other: [RemoteBookmarkNode] = [],
                mobile: [RemoteBookmarkNode] = [], space: [RemoteBookmarkNode] = []) {
        self.id = id
        self.name = name
        self.icon = icon
        self.isolated = isolated
        self.sync = sync
        self.complete = complete
        self.bookmarkHome = bookmarkHome
        self.bar = bar
        self.other = other
        self.mobile = mobile
        self.space = space
    }

    public var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Space" : trimmed
    }

    /// SF Symbol name when the Mac Space uses a built-in `glyph:<key>` icon (`aux_space_glyph_mac.mm`).
    public var symbolName: String? { RemoteSpaceGlyph.symbolName(for: icon) }

    /// Emoji icon when the Mac Space uses a custom emoji instead of a built-in glyph or placeholder dot.
    public var emojiIcon: String? { RemoteSpaceGlyph.emoji(for: icon) }

    public var defaultRoot: RemoteBookmarkRoot { bookmarkHome ? .bar : .space }

    public func nodes(in root: RemoteBookmarkRoot) -> [RemoteBookmarkNode] {
        switch root {
        case .bar: bar
        case .other: other
        case .mobile: mobile
        case .space: space
        }
    }

    public var isEmpty: Bool { bar.isEmpty && other.isEmpty && mobile.isEmpty && space.isEmpty }

    public var bookmarkCount: Int {
        (bar + other + mobile + space).reduce(0) { $0 + $1.bookmarkCount }
    }

    /// Top-level entries to show under this Space:
    /// - When a Space has entries in only one root, flatten that root directly (no redundant extra wrapper folder).
    /// - When the home Space has entries across multiple roots, show `bar` items directly and `other`/`mobile` as top-level folders.
    public var displayEntries: [DisplayEntry] {
        let populated: [(RemoteBookmarkRoot, [RemoteBookmarkNode])] = RemoteBookmarkRoot.allCases.compactMap { root in
            let list = nodes(in: root)
            return list.isEmpty ? nil : (root, list)
        }
        guard !populated.isEmpty else { return [] }
        if populated.count == 1 {
            return populated[0].1.map(DisplayEntry.node)
        }
        var entries: [DisplayEntry] = []
        if !space.isEmpty { entries.append(contentsOf: space.map(DisplayEntry.node)) }
        if !bar.isEmpty { entries.append(contentsOf: bar.map(DisplayEntry.node)) }
        if !other.isEmpty { entries.append(.rootFolder(root: .other, children: other)) }
        if !mobile.isEmpty { entries.append(.rootFolder(root: .mobile, children: mobile)) }
        return entries
    }

    /// Flat list of all leaf URL bookmarks in this Space, with folder breadcrumbs for search and omnibox.
    public var flattenedItems: [RemoteBookmarkItem] {
        let populatedCount = RemoteBookmarkRoot.allCases.filter { !nodes(in: $0).isEmpty }.count
        return RemoteBookmarkRoot.allCases.flatMap { root -> [RemoteBookmarkItem] in
            let list = nodes(in: root)
            guard !list.isEmpty else { return [] }
            let prefix: [String] = populatedCount > 1 && (root == .other || root == .mobile) ? [root.title] : []
            return list.flatMap { $0.flattened(spaceID: id, spaceName: displayName, spaceIcon: icon, path: prefix) }
        }
    }

    public func folder(id targetID: String) -> RemoteBookmarkNode? {
        for root in RemoteBookmarkRoot.allCases {
            for node in nodes(in: root) where node.isFolder {
                if let match = node.folder(id: targetID) { return match }
            }
        }
        return nil
    }
}

/// One searchable leaf bookmark synced from a Mac Space.
public struct RemoteBookmarkItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var nodeID: String
    public var spaceID: String
    public var spaceName: String
    public var spaceIcon: String
    public var root: RemoteBookmarkRoot
    public var folderPath: [String]
    public var title: String
    public var url: URL
    public var isEditable: Bool
    public var node: RemoteBookmarkNode

    public init(id: String, nodeID: String, spaceID: String, spaceName: String, spaceIcon: String,
                root: RemoteBookmarkRoot, folderPath: [String], title: String, url: URL,
                isEditable: Bool, node: RemoteBookmarkNode) {
        self.id = id
        self.nodeID = nodeID
        self.spaceID = spaceID
        self.spaceName = spaceName
        self.spaceIcon = spaceIcon
        self.root = root
        self.folderPath = folderPath
        self.title = title
        self.url = url
        self.isEditable = isEditable
        self.node = node
    }

    public var hostText: String {
        let host = url.host() ?? url.absoluteString
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// Breadcrumb string such as `"Work · Engineering / API"` or `"Personal"`.
    public var locationLabel: String {
        if folderPath.isEmpty { return spaceName }
        return "\(spaceName) · \(folderPath.joined(separator: " / "))"
    }
}

/// Complete snapshot of synced Mac bookmarks across all Spaces.
public struct RemoteBookmarksSnapshot: Codable, Sendable, Hashable {
    public var exportRevision: Int
    public var spaces: [RemoteBookmarkSpace]
    public var canWrite: Bool

    public init(exportRevision: Int = 0, spaces: [RemoteBookmarkSpace] = [], canWrite: Bool = false) {
        self.exportRevision = exportRevision
        self.spaces = spaces
        self.canWrite = canWrite
    }

    public var totalBookmarkCount: Int { spaces.reduce(0) { $0 + $1.bookmarkCount } }
    public var allItems: [RemoteBookmarkItem] { spaces.flatMap(\.flattenedItems) }
}

// MARK: - Wire decoding

enum RemoteBookmarksCodec {
    private static let maxDepth = 127
    private static let webSchemes: Set<String> = ["http", "https"]

    private static func validWebURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(), webSchemes.contains(scheme) else { return nil }
        return url
    }

    /// Decodes the native `remoteControl.bookmarks` (`action: "list"`) payload.
    static func decodeList(_ json: JSONValue) -> RemoteBookmarksSnapshot {
        let revision = json["exportRevision"]?.int ?? 0
        let spaces = (json["spaces"]?.array ?? []).compactMap(decodeRemoteSpace(_:))
        return RemoteBookmarksSnapshot(exportRevision: revision, spaces: spaces, canWrite: true)
    }

    private static func decodeRemoteSpace(_ json: JSONValue) -> RemoteBookmarkSpace? {
        guard let id = json["id"]?.text else { return nil }
        let bookmarks = json["bookmarks"]
        let bar = decodeRemoteNodes(bookmarks?["bar"]?.array ?? [], root: .bar, depth: 0)
        let other = decodeRemoteNodes(bookmarks?["other"]?.array ?? [], root: .other, depth: 0)
        let mobile = decodeRemoteNodes(bookmarks?["mobile"]?.array ?? [], root: .mobile, depth: 0)
        let space = decodeRemoteNodes(bookmarks?["space"]?.array ?? [], root: .space, depth: 0)
        let inferredHome = !bar.isEmpty || !other.isEmpty || !mobile.isEmpty
        return RemoteBookmarkSpace(
            id: id,
            name: json["name"]?.string ?? "",
            icon: json["icon"]?.string ?? "",
            isolated: json["isolated"]?.bool ?? false,
            sync: json["sync"]?.bool ?? true,
            complete: json["complete"]?.bool ?? true,
            bookmarkHome: json["bookmarkHome"]?.bool ?? inferredHome,
            bar: bar,
            other: other,
            mobile: mobile,
            space: space
        )
    }

    private static func decodeRemoteNodes(_ array: [JSONValue], root: RemoteBookmarkRoot, depth: Int) -> [RemoteBookmarkNode] {
        guard depth <= maxDepth else { return [] }
        return array.compactMap { item -> RemoteBookmarkNode? in
            guard let id = item["id"]?.text else { return nil }
            let kindText = item["kind"]?.string
            let title = item["title"]?.string ?? ""
            let parentID = item["parentId"]?.text
            if kindText == "folder" {
                let children = decodeRemoteNodes(item["children"]?.array ?? [], root: root, depth: depth + 1)
                return RemoteBookmarkNode(id: id, kind: .folder, root: root, parentID: parentID, title: title, children: children, isEditable: true)
            }
            guard kindText == "url", let url = validWebURL(item["url"]?.text) else { return nil }
            return RemoteBookmarkNode(id: id, kind: .url, root: root, parentID: parentID, title: title, url: url, isEditable: true)
        }
    }

    /// Decodes a read-only fallback snapshot from `spaces.export({ spaceIds: [], format: "spaces" })` on older Macs (763–773).
    static func decodeSpacesExport(_ json: JSONValue) throws -> RemoteBookmarksSnapshot {
        guard let text = json["text"]?.string,
              let data = text.data(using: .utf8),
              let file = try? RemoteJSON.decoder.decode(JSONValue.self, from: data),
              file["format"]?.string == "aux.spaces" else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent a Spaces export this app doesn't recognize.")
        }
        let spaces = (file["spaces"]?.array ?? []).enumerated().map { index, spaceJSON -> RemoteBookmarkSpace in
            let id = spaceJSON["id"]?.text ?? "space-\(index)"
            let bookmarks = spaceJSON["bookmarks"]
            let bar = decodeFileNodes(bookmarks?["bar"]?.array ?? [], spaceID: id, root: .bar, parentID: nil, pathPrefix: "bar", depth: 0)
            let other = decodeFileNodes(bookmarks?["other"]?.array ?? [], spaceID: id, root: .other, parentID: nil, pathPrefix: "other", depth: 0)
            let mobile = decodeFileNodes(bookmarks?["mobile"]?.array ?? [], spaceID: id, root: .mobile, parentID: nil, pathPrefix: "mobile", depth: 0)
            let space = decodeFileNodes(bookmarks?["space"]?.array ?? [], spaceID: id, root: .space, parentID: nil, pathPrefix: "space", depth: 0)
            let inferredHome = !bar.isEmpty || !other.isEmpty || !mobile.isEmpty
            return RemoteBookmarkSpace(
                id: id,
                name: spaceJSON["name"]?.string ?? "",
                icon: spaceJSON["icon"]?.string ?? "",
                isolated: spaceJSON["isolated"]?.bool ?? false,
                sync: spaceJSON["sync"]?.bool ?? true,
                complete: spaceJSON["complete"]?.bool ?? true,
                bookmarkHome: inferredHome,
                bar: bar,
                other: other,
                mobile: mobile,
                space: space
            )
        }
        return RemoteBookmarksSnapshot(exportRevision: 0, spaces: spaces, canWrite: false)
    }

    private static func decodeFileNodes(_ array: [JSONValue], spaceID: String, root: RemoteBookmarkRoot,
                                        parentID: String?, pathPrefix: String, depth: Int) -> [RemoteBookmarkNode] {
        guard depth <= maxDepth else { return [] }
        return array.enumerated().compactMap { index, item -> RemoteBookmarkNode? in
            let typeText = item["type"]?.string
            let title = item["title"]?.string ?? ""
            let nodeID = "legacy:\(spaceID):\(pathPrefix)/\(index)"
            if typeText == "folder" {
                let children = decodeFileNodes(item["children"]?.array ?? [], spaceID: spaceID, root: root,
                                               parentID: nodeID, pathPrefix: "\(pathPrefix)/\(index)", depth: depth + 1)
                return RemoteBookmarkNode(id: nodeID, kind: .folder, root: root, parentID: parentID, title: title, children: children, isEditable: false)
            }
            guard typeText == "url", let url = validWebURL(item["url"]?.text) else { return nil }
            return RemoteBookmarkNode(id: nodeID, kind: .url, root: root, parentID: parentID, title: title, url: url, isEditable: false)
        }
    }
}

/// Result of a bookmark or folder write on the paired Mac.
/// `deferred` is true when Chromium queued the edit (for example while an isolated Space loads).
public struct RemoteBookmarkWriteResult: Sendable, Equatable {
    public var id: String
    public var deferred: Bool

    public init(id: String, deferred: Bool = false) {
        self.id = id
        self.deferred = deferred
    }
}

// MARK: - RemoteControl API

public extension RemoteControl {
    /// Fetches all Space bookmarks from the paired Mac.
    /// Uses `remoteControl.bookmarks` when the Mac offers `bookmarks-sync-v1`, falling back to read-only `spaces.export` on Macs 763–773.
    func macBookmarks(host: String, useLegacyExport: Bool = false) async throws -> RemoteBookmarksSnapshot {
        if !useLegacyExport {
            do {
                let result = try await call("remoteControl.bookmarks", host: host, input: ["action": "list"], requiring: .bookmarksSync)
                return RemoteBookmarksCodec.decodeList(result)
            } catch let error as RemoteError where error.code == "UNSUPPORTED" || error.isUnsupported || error.code == "NOT_FOUND" {
                // Fall through to read-only `spaces.export` on Macs 763–773.
            }
        }
        let exported = try await call("spaces.export", host: host, input: ["spaceIds": [], "format": "spaces"])
        return try RemoteBookmarksCodec.decodeSpacesExport(exported)
    }

    /// Saves a web bookmark into a Space (or a folder within it) on the paired Mac.
    @discardableResult
    func addMacBookmark(host: String, id: String = UUID().uuidString.lowercased(), spaceID: String,
                        root: RemoteBookmarkRoot? = nil, parentID: String? = nil, title: String, url: URL) async throws -> RemoteBookmarkWriteResult {
        guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) else {
            throw RemoteError(code: "BAD_REQUEST", message: "Only web links can be saved as bookmarks.")
        }
        var input: [String: JSONValue] = [
            "action": "add",
            "id": .string(id.lowercased()),
            "spaceId": .string(spaceID),
            "kind": "url",
            "title": .string(title),
            "url": .string(url.absoluteString),
        ]
        if let root { input["root"] = .string(root.rawValue) }
        if let parentID { input["parentId"] = .string(parentID) }
        let reply = try await call("remoteControl.bookmarks", host: host, input: .object(input), requiring: .bookmarksSync)
        return RemoteBookmarkWriteResult(id: reply["id"]?.text ?? id.lowercased(), deferred: reply["deferred"]?.bool == true)
    }

    /// Creates a bookmark folder in a Space (or inside another folder) on the paired Mac.
    @discardableResult
    func addMacBookmarkFolder(host: String, id: String = UUID().uuidString.lowercased(), spaceID: String,
                              root: RemoteBookmarkRoot? = nil, parentID: String? = nil, title: String) async throws -> RemoteBookmarkWriteResult {
        var input: [String: JSONValue] = [
            "action": "add",
            "id": .string(id.lowercased()),
            "spaceId": .string(spaceID),
            "kind": "folder",
            "title": .string(title),
        ]
        if let root { input["root"] = .string(root.rawValue) }
        if let parentID { input["parentId"] = .string(parentID) }
        let reply = try await call("remoteControl.bookmarks", host: host, input: .object(input), requiring: .bookmarksSync)
        return RemoteBookmarkWriteResult(id: reply["id"]?.text ?? id.lowercased(), deferred: reply["deferred"]?.bool == true)
    }

    /// Renames a bookmark or bookmark folder on the paired Mac, preserving its Space, folder, and sibling order.
    @discardableResult
    func renameMacBookmark(host: String, id: String, title: String) async throws -> RemoteBookmarkWriteResult {
        let reply = try await call("remoteControl.bookmarks", host: host,
                                   input: ["action": "update", "id": .string(id), "title": .string(title)],
                                   requiring: .bookmarksSync)
        return RemoteBookmarkWriteResult(id: reply["id"]?.text ?? id, deferred: reply["deferred"]?.bool == true)
    }

    /// Removes a bookmark or bookmark folder (and its contents) from the paired Mac.
    @discardableResult
    func removeMacBookmark(host: String, id: String) async throws -> RemoteBookmarkWriteResult {
        let reply = try await call("remoteControl.bookmarks", host: host,
                                   input: ["action": "remove", "id": .string(id)],
                                   requiring: .bookmarksSync)
        return RemoteBookmarkWriteResult(id: reply["id"]?.text ?? id, deferred: reply["deferred"]?.bool == true)
    }
}
