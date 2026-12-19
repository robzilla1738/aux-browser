import Foundation

/// A Space as the desktop describes it. The phone mirrors the Mac's Spaces when paired
/// and keeps its own when it isn't.
public struct LinkSpace: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// An emoji, or nil for a dot in the Space's color.
    public var icon: String?
    public var theme: SpaceTheme?
    public var order: Int

    public init(id: String, name: String, icon: String? = nil, theme: SpaceTheme? = nil, order: Int = 0) {
        self.id = id
        self.name = name
        self.icon = icon
        self.theme = theme
        self.order = order
    }
}

public struct LinkPin: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var spaceID: String
    public var title: String
    public var url: URL
    public var order: Int

    public init(id: String, spaceID: String, title: String, url: URL, order: Int = 0) {
        self.id = id
        self.spaceID = spaceID
        self.title = title
        self.url = url
        self.order = order
    }
}

/// An open tab on the Mac.
public struct LinkTab: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var spaceID: String
    public var title: String
    public var url: URL
    public var lastActiveAt: Date
    public var isActive: Bool

    public init(id: String, spaceID: String, title: String, url: URL, lastActiveAt: Date, isActive: Bool = false) {
        self.id = id
        self.spaceID = spaceID
        self.title = title
        self.url = url
        self.lastActiveAt = lastActiveAt
        self.isActive = isActive
    }
}

/// The desktop agent's looks (Settings › Agent › Your agent).
public enum AgentLook: String, Codable, Sendable, CaseIterable, Hashable {
    case classic, ocean, iris, aurora, sunset, custom

    public var title: String {
        switch self {
        case .classic: "Classic"
        case .ocean: "Ocean"
        case .iris: "Iris"
        case .aurora: "Aurora"
        case .sunset: "Sunset"
        case .custom: "Custom"
        }
    }

    public var colors: [RGBColor] {
        switch self {
        case .classic, .custom: ["#FAFAFA", "#A3A3A3", "#525252"]
        case .ocean: ["#38BDF8", "#1D5FA8", "#127A8C"]
        case .iris: ["#A78BFA", "#5B4BDB", "#8B5CF6"]
        case .aurora: ["#5EEAD4", "#1E40AF", "#7C3AED"]
        case .sunset: ["#FB923C", "#BE185D", "#5B21B6"]
        }
    }
}

public struct AgentIdentity: Codable, Sendable, Hashable {
    public var look: AgentLook
    /// Hash of the custom avatar picture on the Mac, when `look == .custom`.
    public var avatarHash: String?

    public init(look: AgentLook = .classic, avatarHash: String? = nil) {
        self.look = look
        self.avatarHash = avatarHash
    }

    public static let `default` = AgentIdentity()
}

/// Mirrors desktop chat status indicators: spinning ring, amber dot, accent dot.
public enum ChatStatus: String, Codable, Sendable, Hashable {
    case idle, working, needsApproval, unread
}

public struct LinkChat: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var updatedAt: Date
    public var status: ChatStatus

    public init(id: String, title: String, updatedAt: Date, status: ChatStatus = .idle) {
        self.id = id
        self.title = title
        self.updatedAt = updatedAt
        self.status = status
    }
}

public struct LinkSnapshot: Codable, Sendable, Hashable {
    public var revision: Int
    public var spaces: [LinkSpace]
    public var pins: [LinkPin]
    public var tabs: [LinkTab]
    public var agent: AgentIdentity
    public var chats: [LinkChat]

    public init(revision: Int, spaces: [LinkSpace], pins: [LinkPin], tabs: [LinkTab], agent: AgentIdentity, chats: [LinkChat]) {
        self.revision = revision
        self.spaces = spaces
        self.pins = pins
        self.tabs = tabs
        self.agent = agent
        self.chats = chats
    }
}

public struct Citation: Codable, Sendable, Hashable, Identifiable {
    public var id: Int
    public var title: String
    public var url: URL

    public init(id: Int, title: String, url: URL) {
        self.id = id
        self.title = title
        self.url = url
    }
}

public enum ChatRole: String, Codable, Sendable, Hashable {
    case user, assistant, system
}

public struct ChatMessage: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var role: ChatRole
    public var text: String
    public var createdAt: Date
    public var citations: [Citation]

    public init(id: String = UUID().uuidString, role: ChatRole, text: String, createdAt: Date = .now, citations: [Citation] = []) {
        self.id = id
        self.role = role
        self.text = text
        self.createdAt = createdAt
        self.citations = citations
    }
}

/// What the agent can see about the page you're on.
public struct PageContext: Codable, Sendable, Hashable {
    public var url: URL
    public var title: String
    public var text: String
    public var selection: String?

    public init(url: URL, title: String, text: String, selection: String? = nil) {
        self.url = url
        self.title = title
        self.text = text
        self.selection = selection
    }
}

public struct LinkApproval: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var detail: String

    public init(id: String, title: String, detail: String) {
        self.id = id
        self.title = title
        self.detail = detail
    }
}

/// Events from one agent turn running on the Mac.
public enum AgentTurnEvent: Sendable, Hashable {
    case started(chatID: String, turnID: String)
    case textDelta(String)
    case toolStarted(id: String, name: String, summary: String)
    case toolFinished(id: String, ok: Bool, summary: String)
    case approvalRequested(LinkApproval)
    case done
    case failed(String)
}

/// A routine that runs on the Mac on a schedule, with the Mac's agent and browser.
public struct LinkRoutine: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// What the agent is told each run.
    public var prompt: String
    /// An RFC 5545 rule: `FREQ=DAILY`, `FREQ=WEEKLY;BYDAY=…` or `FREQ=HOURLY;INTERVAL=n`, with `BYHOUR` and `BYMINUTE`.
    public var rrule: String
    /// `active`, `paused` or `completed`; other values are shown as paused.
    public var status: String
    public var nextRunAt: Date?
    public var lastRunAt: Date?
    public var details: LinkRoutineDetails?

    public init(id: String, name: String, prompt: String, rrule: String, status: String = "active", nextRunAt: Date? = nil, lastRunAt: Date? = nil, details: LinkRoutineDetails? = nil) {
        self.id = id
        self.name = name
        self.prompt = prompt
        self.rrule = rrule
        self.status = status
        self.nextRunAt = nextRunAt
        self.lastRunAt = lastRunAt
        self.details = details
    }

    public var isActive: Bool { status == "active" }
}

/// How the phone set a routine up, which the Mac keeps as-is so the phone can edit it later.
public struct LinkRoutineDetails: Codable, Sendable, Hashable {
    /// `briefing`, `watch` or `task`.
    public var kind: String
    public var url: URL?
    /// The user's own words, before the phone wrote the prompt.
    public var brief: String

    public init(kind: String, url: URL?, brief: String) {
        self.kind = kind
        self.url = url
        self.brief = brief
    }
}
