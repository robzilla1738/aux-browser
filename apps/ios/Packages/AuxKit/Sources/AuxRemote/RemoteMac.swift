import Foundation

public enum RemotePushEnvironment: String, Sendable {
    case sandbox, production
}

/// Which alerts a phone gets: a chat needing you (approval, question, confirm), or a chat finishing.
public enum RemotePushCategory: String, Sendable, CaseIterable {
    case attention, completion
}

public enum RemotePushKind: String, Sendable, Codable, CaseIterable {
    case approval, question, confirmation, done, failed

    var category: RemotePushCategory {
        switch self {
        case .approval, .question, .confirmation: .attention
        case .done, .failed: .completion
        }
    }
}

/// How much a phone hears from its Macs beyond which kinds. Each is about results (finished chats and errors); what
/// needs you always comes through. The default is today's: routines' results too, with sound, every one.
public struct RemotePushPreferences: Sendable, Codable, Hashable {
    /// The fewest seconds between two result alerts.
    public enum Pace: Int, Sendable, Codable, CaseIterable {
        case every = 0, fiveMinutes = 300, quarterHour = 900, hour = 3600
    }

    public var routines = true
    /// Results go to Notification Center without a sound, a banner or lighting the screen.
    public var quietResults = false
    public var pace = Pace.every

    public init(routines: Bool = true, quietResults: Bool = false, pace: Pace = .every) {
        self.routines = routines
        self.quietResults = quietResults
        self.pace = pace
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        routines = try c.decodeIfPresent(Bool.self, forKey: .routines) ?? true
        quietResults = try c.decodeIfPresent(Bool.self, forKey: .quietResults) ?? false
        pace = (try? c.decodeIfPresent(Pace.self, forKey: .pace)) ?? .every
    }

    /// The service's shape (aux-cloud remote-push.ts `pushPreferences`).
    var json: JSONValue {
        ["routines": .bool(routines), "quietResults": .bool(quietResults), "resultInterval": .number(Double(pace.rawValue))]
    }
}

public struct RemotePushRegistration: Sendable, Equatable {
    public var categories: [RemotePushCategory]
    public var delivering: Bool
}

/// One open tab in the Mac's browser.
public struct RemoteMacTab: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var url: URL
    public var title: String
    public var faviconURL: URL?
    public var active: Bool
    public var folderID: String?

    public init(id: String, url: URL, title: String, faviconURL: URL? = nil, active: Bool = false, folderID: String? = nil) {
        self.id = id
        self.url = url
        self.title = title
        self.faviconURL = faviconURL
        self.active = active
        self.folderID = folderID
    }

    init?(json: JSONValue) {
        guard let url = json["url"]?.text.flatMap(URL.init(string:)), ["http", "https"].contains(url.scheme?.lowercased()) else { return nil }
        let id = json["id"]?.text ?? json["id"]?.int.map(String.init) ?? url.absoluteString
        self.init(id: id, url: url, title: json["title"]?.text ?? url.host() ?? url.absoluteString,
                  faviconURL: json["faviconUrl"]?.text.flatMap(URL.init(string:)), active: json["active"]?.bool ?? false,
                  folderID: json["folderId"]?.text)
    }
}

/// One pinned tab in a Mac Space.
public struct RemoteMacPin: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var url: URL
    public var title: String
    public var order: Int

    public init(id: String, url: URL, title: String, order: Int) {
        self.id = id
        self.url = url
        self.title = title
        self.order = order
    }

    init?(json: JSONValue) {
        guard let url = json["url"]?.text.flatMap(URL.init(string:)),
              ["http", "https"].contains(url.scheme?.lowercased()) else { return nil }
        let id = json["id"]?.text ?? url.absoluteString
        let title = json["title"]?.text ?? url.host() ?? url.absoluteString
        self.init(id: id, url: url, title: title, order: json["order"]?.int ?? 0)
    }
}

/// A Space's tabs on the Mac. Each Space is backed by a hidden browser profile there (isolated or shared).
public struct RemoteMacSpace: Codable, Sendable, Hashable, Identifiable {
    public struct Folder: Codable, Sendable, Hashable, Identifiable {
        public var id: String
        public var title: String
        public var parentID: String?

        public init(id: String, title: String, parentID: String? = nil) {
            self.id = id
            self.title = title
            self.parentID = parentID
        }

        init?(json: JSONValue) {
            guard let id = json["id"]?.text, let title = json["title"]?.text else { return nil }
            self.init(id: id, title: title, parentID: json["parentId"]?.text)
        }
    }

    public enum Entry: Sendable, Hashable, Identifiable {
        case tab(RemoteMacTab)
        case folder(Folder, [Entry])

        public var id: String {
            switch self {
            case .tab(let tab): "tab:\(tab.id)"
            case .folder(let folder, _): "folder:\(folder.id)"
            }
        }
    }

    public var id: String
    public var profileID: String?
    public var spaceID: String?
    public var label: String
    public var icon: String?
    public var colorHex: String?
    public var order: Int?
    /// False when an isolated Space's profile isn't currently loaded on the Mac (so its open tabs are unknown, not empty).
    public var isLoaded: Bool
    public var tabs: [RemoteMacTab]
    public var folders: [Folder]
    public var pins: [RemoteMacPin]

    public init(id: String, label: String, tabs: [RemoteMacTab], folders: [Folder] = [],
                pins: [RemoteMacPin] = [], profileID: String? = nil, spaceID: String? = nil,
                icon: String? = nil, colorHex: String? = nil, order: Int? = nil, isLoaded: Bool = true) {
        self.id = id
        self.profileID = profileID ?? id
        self.spaceID = spaceID
        self.label = label
        self.icon = icon
        self.colorHex = colorHex
        self.order = order
        self.isLoaded = isLoaded
        self.tabs = tabs
        self.folders = folders
        self.pins = pins
    }

    init?(json: JSONValue) {
        let spaceID = json["spaceId"]?.text
        let profileID = json["profileId"]?.text
        guard let id = spaceID ?? profileID else { return nil }
        let label = json["name"]?.text ?? json["label"]?.text ?? "Space"
        self.init(
            id: id,
            label: label,
            tabs: (json["tabs"]?.array ?? []).compactMap(RemoteMacTab.init(json:)),
            folders: (json["folders"]?.array ?? []).compactMap(Folder.init(json:)),
            pins: (json["pins"]?.array ?? []).compactMap(RemoteMacPin.init(json:)),
            profileID: profileID ?? id,
            spaceID: spaceID,
            icon: json["icon"]?.text,
            colorHex: json["color"]?.text,
            order: json["order"]?.int,
            isLoaded: json["loaded"]?.bool ?? true
        )
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        profileID = try c.decodeIfPresent(String.self, forKey: .profileID) ?? id
        spaceID = try c.decodeIfPresent(String.self, forKey: .spaceID)
        label = try c.decode(String.self, forKey: .label)
        icon = try c.decodeIfPresent(String.self, forKey: .icon)
        colorHex = try c.decodeIfPresent(String.self, forKey: .colorHex)
        order = try c.decodeIfPresent(Int.self, forKey: .order)
        isLoaded = try c.decodeIfPresent(Bool.self, forKey: .isLoaded) ?? true
        tabs = try c.decodeIfPresent([RemoteMacTab].self, forKey: .tabs) ?? []
        folders = try c.decodeIfPresent([Folder].self, forKey: .folders) ?? []
        pins = try c.decodeIfPresent([RemoteMacPin].self, forKey: .pins) ?? []
    }

    public var displayName: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Space" : trimmed
    }

    /// SF Symbol name when the Mac Space uses a built-in `glyph:<key>` icon.
    public var symbolName: String? { icon.flatMap(RemoteSpaceGlyph.symbolName(for:)) }

    /// Emoji icon when the Mac Space uses a custom emoji instead of a built-in glyph or placeholder dot.
    public var emojiIcon: String? { icon.flatMap(RemoteSpaceGlyph.emoji(for:)) }

    public var orderedTabs: [RemoteMacTab] { tabs.filter(\.active) + tabs.filter { !$0.active } }

    /// Open tabs follow their folder hierarchy. Tabs with missing or invalid folder metadata still open from the Space.
    public var entries: [Entry] {
        let ordered = orderedTabs
        let tabsInFolder = Dictionary(grouping: ordered, by: \.folderID)
        var unique = Set<String>()
        let foldersInParent = Dictionary(grouping: folders.filter { unique.insert($0.id).inserted }, by: \.parentID)
        var placed = Set<String>()
        func beneath(_ parentID: String?, depth: Int) -> [Entry] {
            let direct = (tabsInFolder[parentID] ?? []).filter { placed.insert($0.id).inserted }.map(Entry.tab)
            // Keep an unexpectedly deep or detached hierarchy from hiding those tabs.
            guard depth < 32 else { return direct }
            let nested = (foldersInParent[parentID] ?? []).compactMap { folder -> Entry? in
                let children = beneath(folder.id, depth: depth + 1)
                return children.isEmpty ? nil : .folder(folder, children)
            }
            return direct + nested
        }
        let root = beneath(nil, depth: 0)
        return root + ordered.filter { placed.insert($0.id).inserted }.map(Entry.tab)
    }
}

public struct RemoteSkill: Sendable, Hashable, Identifiable {
    public var name: String
    public var description: String
    public var id: String { name }

    public init(name: String, description: String) {
        self.name = name
        self.description = description
    }
}

/// A routine on the Mac. One synced from another Mac is listed read-only and runs only there.
public struct RemoteRoutine: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var prompt: String?
    public var rrule: String?
    public var status: String
    public var nextRunAt: Date?
    public var revision: Int?
    public var projectID: String?
    public var parentSessionID: String?
    public var readOnly: Bool
    public var runsOn: String?

    public init(id: String, name: String, prompt: String? = nil, rrule: String? = nil, status: String = "active",
                nextRunAt: Date? = nil, revision: Int? = nil, projectID: String? = nil, parentSessionID: String? = nil,
                readOnly: Bool = false, runsOn: String? = nil) {
        self.id = id
        self.name = name
        self.prompt = prompt
        self.rrule = rrule
        self.status = status
        self.nextRunAt = nextRunAt
        self.revision = revision
        self.projectID = projectID
        self.parentSessionID = parentSessionID
        self.readOnly = readOnly
        self.runsOn = runsOn
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        self.init(id: id,
                  name: json["name"]?.text ?? json["title"]?.text ?? "Routine",
                  prompt: json["prompt"]?.text,
                  rrule: json["rrule"]?.text,
                  status: json["status"]?.text ?? "active",
                  nextRunAt: json["nextRunAt"]?.date,
                  revision: json["revision"]?.int,
                  projectID: json["projectId"]?.text,
                  parentSessionID: json["parentSessionId"]?.text,
                  readOnly: json["readOnly"]?.bool ?? false,
                  runsOn: json["runsOn"]?["deviceName"]?.text)
    }

    public var isPaused: Bool { status == "paused" }
    public var isActive: Bool { status == "active" }
    public var canRunHere: Bool { !readOnly }
    public var canEdit: Bool { !readOnly }
}

/// A verified Computer Use playbook saved on the paired Mac (`chats.computerPlaybooks`).
public struct RemoteComputerPlaybook: Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Hashable { case mac, browser }

    public var id: String
    public var name: String
    public var kind: Kind
    public var space: String
    public var target: String

    public init(id: String, name: String, kind: Kind, space: String, target: String) {
        self.id = id
        self.name = name
        self.kind = kind
        self.space = space
        self.target = target
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.text,
              let name = json["name"]?.text,
              let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:)),
              let target = json["target"]?.text else { return nil }
        self.init(id: id, name: name, kind: kind, space: json["space"]?.text ?? "", target: target)
    }

    /// Human-readable target label: site host for browser playbooks, or app identifier for Mac playbooks.
    public var displayTarget: String {
        if kind == .browser, let url = URL(string: target), let host = url.host() {
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return target
    }
}

/// What a Mac added for this app: its tabs, opening a link there, its skills, routines, and Computer Use playbooks.
/// A Mac on an older Aux refuses these with FORBIDDEN or NOT_FOUND, so the app leaves them out (`isUnsupported`).
public extension RemoteControl {
    func macTabs(host: String, includingUnassigned: Bool = false) async throws -> [RemoteMacSpace] {
        let result = try await call("tabs.list", host: host, input: [:])
        let raw: [JSONValue]
        if let spaces = result["spaces"]?.array, !spaces.isEmpty {
            raw = spaces
        } else {
            raw = result["profiles"]?.array ?? []
        }
        var decoded = raw.compactMap(RemoteMacSpace.init(json:))
        // A directory can omit stale profiles while they still have open pages. Preserve those tabs for
        // the All view. Their profile label and profile-local Space IDs are not directory metadata.
        if includingUnassigned, decoded.contains(where: { $0.spaceID != nil || $0.order != nil }) {
            var seen = Set(decoded.flatMap { $0.tabs.map(\.id) })
            for profile in result["profiles"]?.array ?? [] {
                guard let row = RemoteMacSpace(json: profile), let profileID = row.profileID else { continue }
                let extra = row.tabs.filter { seen.insert($0.id).inserted }
                if !extra.isEmpty {
                    decoded.append(RemoteMacSpace(id: "unassigned:" + profileID, label: row.label, tabs: extra, profileID: profileID))
                }
            }
        }
        guard decoded.contains(where: { $0.order != nil }) else { return decoded }
        return decoded.enumerated().sorted { lhs, rhs in
            let leftOrder = lhs.element.order ?? Int.max
            let rightOrder = rhs.element.order ?? Int.max
            if leftOrder != rightOrder { return leftOrder < rightOrder }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    /// Opens a web link in the Mac's browser, in its default Space unless one is named.
    func openOnMac(_ url: URL, host: String, profile: String? = nil, space: String? = nil) async throws {
        guard ["http", "https"].contains(url.scheme?.lowercased()), url.user() == nil, url.password() == nil else {
            throw RemoteError(code: "BAD_REQUEST", message: "Only web links open on your Mac.")
        }
        var input: [String: JSONValue] = ["operation": "open", "url": .string(url.absoluteString)]
        if let profile { input["profile"] = .string(profile) }
        if let space { input["space"] = .string(space) }
        let result = try await call("cli.browserRoute", host: host, input: .object(input))
        if result["ok"]?.bool == false {
            throw RemoteError(code: result["code"]?.text, message: result["error"]?.text ?? result["message"]?.text ?? "Your Mac couldn't open that link.")
        }
    }

    func skills(host: String) async throws -> [RemoteSkill] {
        let result = try await call("cli.skillsList", host: host, input: [:])
        return (result.array ?? []).compactMap { item in
            item["name"]?.text.map { RemoteSkill(name: $0, description: item["description"]?.text ?? "") }
        }
    }

    func routines(host: String) async throws -> [RemoteRoutine] {
        let result = try await call("routines.list", host: host, input: [:])
        return (result.array ?? result["routines"]?.array ?? []).compactMap(RemoteRoutine.init(json:)).filter { $0.status != "deleted" }
    }

    func runRoutine(_ id: String, host: String) async throws {
        _ = try await call("routines.runNow", host: host, input: ["routineId": .string(id)])
    }

    func computerPlaybooks(host: String) async throws -> [RemoteComputerPlaybook] {
        let result = try await call("chats.computerPlaybooks", host: host, input: [:])
        return (result.array ?? []).compactMap(RemoteComputerPlaybook.init(json:))
    }

    func forgetComputerPlaybook(_ id: String, host: String) async throws {
        _ = try await call("chats.forgetComputerPlaybook", host: host, input: ["id": .string(id)])
    }
}

public extension RemoteError {
    /// The Mac runs an Aux from before it offered this. A Mac refusing an unpaired phone is FORBIDDEN too, and isn't this.
    var isUnsupported: Bool { code == "FORBIDDEN" && !isPairingRequired }
}
