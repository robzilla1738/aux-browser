import Foundation

// The chat where someone typed /swarm coordinates a team of agents on the Mac. Each worker has
// its own chat. The workers communicate through an append-only board
// with channels and `@mentions`. Everything here is read leniently: a field the Mac leaves out or adds never drops a
// swarm, a member or a post, and a kind or state this build doesn't know falls back to the closest it does.

// MARK: Board

/// One post on a swarm's board (`board.jsonl`), as `swarm.board` and `swarm:updated` send it.
public struct SwarmMessage: Sendable, Hashable, Identifiable {
    public enum Kind: Sendable, Hashable {
        case message, brief, system, control, user
        case other(String)

        public init(raw: String?) {
            switch raw?.lowercased() {
            case nil, "", "message": self = .message
            case "brief": self = .brief
            case "system": self = .system
            case "control": self = .control
            case "user": self = .user
            case .some(let other): self = .other(other)
            }
        }

        public var raw: String {
            switch self {
            case .message: "message"
            case .brief: "brief"
            case .system: "system"
            case .control: "control"
            case .user: "user"
            case .other(let raw): raw
            }
        }
    }

    /// A channel change (`kind: control`): never unread, never wakes anyone.
    public struct Control: Sendable, Hashable {
        public var op: String
        public var channel: String
        public var topic: String?
        public var members: [String]

        public init(op: String, channel: String, topic: String? = nil, members: [String] = []) {
            self.op = op
            self.channel = channel
            self.topic = topic
            self.members = members
        }

        public init?(json: JSONValue?) {
            guard let json, json.object != nil else { return nil }
            self.init(op: json["op"]?.text ?? "update", channel: json["channel"]?.text ?? "main", topic: json["topic"]?.text,
                      members: (json["members"]?.array ?? []).compactMap(\.text))
        }
    }

    /// The bracketed tags the swarm contract uses at the start of a report: `[done]`, `[stall]`, `[error]`, `[quota]`.
    public enum Marker: String, Sendable, Hashable, CaseIterable {
        case done, stall, error, quota, blocked

        public var isProblem: Bool { self != .done }
    }

    public var seq: Int
    public var agent: String
    public var text: String
    public var time: Date?
    public var channel: String
    public var kind: Kind
    public var mentions: [String]
    public var channelMentions: [String]
    public var all: Bool
    public var control: Control?

    public var id: Int { seq }

    public init(seq: Int, agent: String, text: String, time: Date? = nil, channel: String = "main", kind: Kind = .message,
                mentions: [String]? = nil, channelMentions: [String]? = nil, all: Bool? = nil, control: Control? = nil) {
        self.seq = seq
        self.agent = agent
        self.text = text
        self.time = time
        self.channel = channel
        self.kind = kind
        let tokens = (mentions == nil || channelMentions == nil || all == nil) ? SwarmText.tokens(text) : []
        self.mentions = mentions ?? SwarmText.mentions(in: tokens)
        self.channelMentions = channelMentions ?? SwarmText.channels(in: tokens)
        self.all = all ?? tokens.contains(.all)
        self.control = control
    }

    public init?(json: JSONValue) {
        guard let seq = json["seq"]?.int else { return nil }
        let text = json["text"]?.string ?? ""
        let agent = json["agent"]?.text ?? json["from"]?.text ?? "swarm"
        let rawKind = Kind(raw: json["kind"]?.text)
        let kind: Kind = (rawKind == .message && agent.caseInsensitiveCompare("you") == .orderedSame) ? .user : rawKind
        self.init(
            seq: seq,
            agent: agent,
            text: text,
            time: json["time"]?.date ?? json["createdAt"]?.date,
            channel: json["channel"]?.text ?? "main",
            kind: kind,
            mentions: json["mentions"]?.array.map { $0.compactMap(\.text).map { $0.lowercased() } },
            channelMentions: json["channelMentions"]?.array.map { $0.compactMap(\.text) },
            all: json["all"]?.bool,
            control: Control(json: json["control"])
        )
    }

    /// The first bracketed tag in the post, wherever the writer put it (`@coordinator [done] fixed`).
    public var marker: Marker? {
        let lower = text.lowercased()
        var best: (Marker, String.Index)?
        for marker in Marker.allCases {
            if let range = lower.range(of: "[\(marker.rawValue)]"), best == nil || range.lowerBound < best!.1 {
                best = (marker, range.lowerBound)
            }
        }
        return best?.0
    }

    /// Whether this post names `member` (directly, as `@all`, or through a numbered group's base name).
    public func names(_ member: String) -> Bool {
        let name = member.lowercased()
        if all { return true }
        return mentions.contains { $0 == name || SwarmText.isGroup($0, of: name) }
    }

    /// Never unread and never shown as a bubble: channel opens, joins and archives.
    public var isQuiet: Bool { kind == .control }

    /// The author Aux writes its own board lines as (a stop, the person's kill or model switch, a chat joining).
    /// Reserved: no member is ever called this.
    public static let auxAuthor = "aux"

    /// A line Aux wrote, not a member.
    public var isFromAux: Bool { agent.caseInsensitiveCompare(Self.auxAuthor) == .orderedSame }
}

/// A page of the board (`swarm.board`): the board's head, the posts asked for, and whether older ones remain.
public struct SwarmBoardPage: Sendable, Hashable {
    public var head: Int
    public var messages: [SwarmMessage]
    public var hasEarlier: Bool

    public init(head: Int, messages: [SwarmMessage], hasEarlier: Bool) {
        self.head = head
        self.messages = messages
        self.hasEarlier = hasEarlier
    }

    public init(json: JSONValue) {
        let messages = (json["messages"]?.array ?? []).compactMap(SwarmMessage.init(json:)).sorted { $0.seq < $1.seq }
        self.init(head: json["head"]?.int ?? messages.last?.seq ?? 0, messages: messages, hasEarlier: json["hasEarlier"]?.bool ?? false)
    }
}

// MARK: Members and channels

public struct SwarmMember: Sendable, Hashable, Identifiable {
    public enum Role: String, Sendable, Hashable, CaseIterable {
        case coordinator, worker, narrator, monitor

        public init(raw: String?) { self = raw.flatMap { Role(rawValue: $0.lowercased()) } ?? .worker }
    }

    public enum State: String, Sendable, Hashable, CaseIterable {
        case working, waiting, stopped, killed

        public init(raw: String?) {
            switch raw?.lowercased() {
            case "working", "running", "busy": self = .working
            case "stopped", "errored", "error", "failed", "interrupted": self = .stopped
            case "killed", "retired", "removed": self = .killed
            default: self = .waiting
            }
        }
    }

    public enum WakeMode: String, Sendable, Hashable {
        case mentions, anything
    }

    public struct Workspace: Sendable, Hashable {
        public enum Mode: String, Sendable, Hashable {
            case inherit, share, branch
        }

        public var mode: Mode
        public var path: String

        public init(mode: Mode = .inherit, path: String = "") {
            self.mode = mode
            self.path = path
        }

        public init(json: JSONValue?) {
            self.init(mode: json?["mode"]?.text.flatMap { Mode(rawValue: $0.lowercased()) } ?? .inherit, path: json?["path"]?.text ?? "")
        }
    }

    public var name: String
    public var role: Role
    public var sessionID: String?
    public var state: State
    public var wakeMode: WakeMode
    public var model: RemoteModelSelection?
    public var channels: [String]
    public var workspace: Workspace
    public var addedBy: String?
    public var lastReadSeq: Int
    public var lastPostSeq: Int?
    public var waitSince: Date?
    public var createdAt: Date?
    public var killedAt: Date?
    /// The narrator's two to five words on what this member is doing.
    public var now: String?
    /// Waiting because its provider ran out of quota, not because it has nothing to do.
    public var quotaPaused: Bool
    /// One of the person's own chats that joined the swarm, rather than one the swarm made.
    public var joined: Bool

    public var id: String { name }

    public init?(json: JSONValue, name fallbackName: String? = nil) {
        guard let name = json["name"]?.text ?? fallbackName else { return nil }
        self.name = name
        role = Role(raw: json["role"]?.text)
        sessionID = json["sessionId"]?.text
        state = State(raw: json["state"]?.text)
        wakeMode = json["wakeMode"]?.text.flatMap { WakeMode(rawValue: $0.lowercased()) } ?? .mentions
        model = RemoteModelSelection(json: json["model"])
        channels = (json["channels"]?.array ?? []).compactMap(\.text)
        workspace = Workspace(json: json["workspace"])
        addedBy = json["addedBy"]?.text
        lastReadSeq = json["lastReadSeq"]?.int ?? 0
        lastPostSeq = json["lastPostSeq"]?.int
        waitSince = json["waitSince"]?.date
        createdAt = json["createdAt"]?.date
        killedAt = json["killedAt"]?.date
        now = json["now"]?.text
        quotaPaused = json["quotaPaused"]?.bool ?? false
        joined = json["joined"]?.bool ?? false
    }

    public var isLive: Bool { state != .killed }
    /// The person can't kill the coordinator: stopping the whole swarm is Stop all.
    public var canBeKilled: Bool { role != .coordinator && state != .killed }
}

public struct SwarmChannel: Sendable, Hashable, Identifiable {
    public var name: String
    public var topic: String
    public var creator: String?
    public var subscribers: [String]
    public var archived: Bool
    public var createdAt: Date?

    public var id: String { name }

    public init?(json: JSONValue, name fallbackName: String? = nil) {
        guard let name = json["name"]?.text ?? fallbackName else { return nil }
        self.name = name
        topic = json["topic"]?.text ?? ""
        creator = json["creator"]?.text
        subscribers = (json["subscribers"]?.array ?? []).compactMap(\.text)
        archived = json["archived"]?.bool ?? false
        createdAt = json["createdAt"]?.date
    }
}

// MARK: Swarms

public struct SwarmCounts: Sendable, Hashable {
    public var working: Int
    public var waiting: Int
    public var stopped: Int
    public var killed: Int
    public var total: Int

    public init(working: Int = 0, waiting: Int = 0, stopped: Int = 0, killed: Int = 0, total: Int? = nil) {
        self.working = working
        self.waiting = waiting
        self.stopped = stopped
        self.killed = killed
        self.total = total ?? working + waiting + stopped + killed
    }

    public init(json: JSONValue?) {
        self.init(working: json?["working"]?.int ?? 0, waiting: json?["waiting"]?.int ?? 0, stopped: json?["stopped"]?.int ?? 0,
                  killed: json?["killed"]?.int ?? 0, total: json?["total"]?.int)
    }

    public init(members: [SwarmMember]) {
        self.init(working: members.filter { $0.state == .working }.count, waiting: members.filter { $0.state == .waiting }.count,
                  stopped: members.filter { $0.state == .stopped }.count, killed: members.filter { $0.state == .killed }.count)
    }

    /// Members that haven't been killed.
    public var live: Int { max(0, total - killed) }
}

public struct SwarmSummary: Sendable, Hashable, Identifiable {
    public enum Status: String, Sendable, Hashable {
        case working, waiting, stopped, done

        public init(raw: String?) { self = raw.flatMap { Status(rawValue: $0.lowercased()) } ?? .waiting }
    }

    public var id: String
    public var coordinatorID: String
    public var title: String
    public var cwd: String
    public var createdAt: Date?
    public var updatedAt: Date?
    public var head: Int
    public var done: Bool
    /// The person stopped it (Stop All, or archiving): it rests until they message the coordinator or wake someone.
    public var stopped: Bool
    /// When it was archived: hidden from the list, stopped, nothing deleted.
    public var archivedAt: Date?
    public var status: Status
    public var counts: SwarmCounts
    public var lastMessage: SwarmMessage?

    public var isArchived: Bool { archivedAt != nil }

    public init?(json: JSONValue) {
        guard let id = json["swarmId"]?.text ?? json["id"]?.text else { return nil }
        self.id = id
        coordinatorID = json["coordinatorId"]?.text ?? ""
        title = json["title"]?.text ?? "Swarm"
        cwd = json["cwd"]?.text ?? ""
        createdAt = json["createdAt"]?.date
        updatedAt = json["updatedAt"]?.date ?? createdAt
        head = json["head"]?.int ?? 0
        done = json["done"]?.bool ?? false
        stopped = json["stopped"]?.bool ?? false
        archivedAt = json["archivedAt"]?.date
        status = json["status"]?.text.map { Status(raw: $0) } ?? (done ? .done : stopped ? .stopped : .waiting)
        counts = SwarmCounts(json: json["counts"])
        lastMessage = json["lastMessage"].flatMap(SwarmMessage.init(json:))
    }

    /// The status the Mac gives a swarm with these members (`summaryOf`): done once the coordinator posted `[done]`,
    /// working while anyone works, stopped once the person stopped it or every live member is stopped, else waiting.
    public static func status(of members: [SwarmMember], done: Bool, stopped: Bool) -> Status {
        if done { return .done }
        if members.contains(where: { $0.state == .working }) { return .working }
        let live = members.filter(\.isLive)
        return stopped || (!live.isEmpty && live.allSatisfy { $0.state == .stopped }) ? .stopped : .waiting
    }

    /// The folder it works in, by its last component.
    public var folderName: String? {
        let trimmed = cwd.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return trimmed.isEmpty ? nil : trimmed.split(separator: "/").last.map(String.init)
    }
}

/// A mention edge: how many times `from` named `to` on the board.
public struct SwarmEdge: Sendable, Hashable {
    public var from: String
    public var to: String
    public var count: Int

    public init(from: String, to: String, count: Int) {
        self.from = from
        self.to = to
        self.count = count
    }

    public init?(json: JSONValue) {
        guard let from = json["from"]?.text, let to = json["to"]?.text else { return nil }
        self.init(from: from, to: to, count: max(1, json["count"]?.int ?? 1))
    }
}

/// Disk-space warning reported by Mac 812+ `swarm.get` (`storagePressure`).
public struct SwarmStoragePressure: Sendable, Hashable {
    public enum Area: String, Sendable, Hashable {
        case aux, project
    }

    public var availableGB: Double
    public var area: Area

    public init(availableGB: Double, area: Area) {
        self.availableGB = availableGB
        self.area = area
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json,
              let availableGB = json["availableGB"]?.double, availableGB.isFinite, availableGB >= 0 else { return nil }
        let area = json["area"]?.text.flatMap { Area(rawValue: $0.lowercased()) } ?? .project
        self.init(availableGB: availableGB, area: area)
    }

    /// Human-readable free space label matching desktop `StorageWarning.tsx`.
    public var freeLabel: String {
        if availableGB < 0.1 { return "Less than 100 MB" }
        return "\(availableGB.formatted(.number.precision(.fractionLength(0...1)))) GB"
    }

    /// Headline sentence matching desktop `StorageWarning.tsx`.
    public var headline: String {
        switch area {
        case .aux: "\(freeLabel) free on the Aux disk."
        case .project: "\(freeLabel) free on the project disk."
        }
    }

    /// Actionable guidance matching desktop `StorageWarning.tsx`.
    public var detail: String {
        "Check build caches before starting more workers. A full disk can interrupt chat and mobile access."
    }
}

/// `swarm.get`: the swarm, its roster, channels, the narrator's Overview and the mention graph.
public struct SwarmDetail: Sendable, Hashable {
    public var summary: SwarmSummary
    public var members: [SwarmMember]
    public var channels: [SwarmChannel]
    public var view: SwarmView?
    public var edges: [SwarmEdge]
    /// Low-disk-space reading from Mac 812+ when either the Aux or project volume is under pressure.
    public var storagePressure: SwarmStoragePressure?

    public init?(json: JSONValue) {
        guard let summary = SwarmSummary(json: json["swarm"] ?? json) else { return nil }
        self.summary = summary
        members = Self.list(json["members"], SwarmMember.init(json:name:))
        channels = Self.list(json["channels"], SwarmChannel.init(json:name:))
        view = json["view"].flatMap(SwarmView.init(json:))
        edges = (json["graph"]?["edges"]?.array ?? json["edges"]?.array ?? []).compactMap(SwarmEdge.init(json:))
        storagePressure = SwarmStoragePressure(json: json["storagePressure"])
    }

    /// An array, or a map keyed by name as `members.json` and `channels.json` keep them.
    private static func list<T>(_ json: JSONValue?, _ make: (JSONValue, String?) -> T?) -> [T] {
        if let array = json?.array { return array.compactMap { make($0, nil) } }
        if let object = json?.object { return object.keys.sorted().compactMap { key in object[key].flatMap { make($0, key) } } }
        return []
    }

    public var coordinator: SwarmMember? { members.first { $0.role == .coordinator } }
    public func member(_ name: String) -> SwarmMember? {
        let lower = name.lowercased()
        return members.first { $0.name.lowercased() == lower }
    }
}

/// `swarm.start`.
public struct SwarmStartResult: Sendable, Hashable {
    public var swarmID: String
    public var sessionID: String
    public var created: Bool

    public init(swarmID: String, sessionID: String, created: Bool) {
        self.swarmID = swarmID
        self.sessionID = sessionID
        self.created = created
    }
}

/// `swarm.forSession`: the swarm a chat belongs to, and as whom.
public struct SwarmMembership: Sendable, Hashable {
    public var swarmID: String
    public var member: String?
    public var coordinatorID: String?

    public init(swarmID: String, member: String?, coordinatorID: String?) {
        self.swarmID = swarmID
        self.member = member
        self.coordinatorID = coordinatorID
    }

    public init?(json: JSONValue) {
        guard let swarmID = json["swarmId"]?.text else { return nil }
        self.init(swarmID: swarmID, member: json["member"]?.text, coordinatorID: json["coordinatorId"]?.text)
    }
}

// MARK: The narrator's Overview

/// The narrator's `view.json`. Every field is optional; what the narrator didn't write is simply absent.
public struct SwarmView: Sendable, Hashable {
    public struct Short: Sendable, Hashable {
        public var title: String?
        public var line: String?

        init?(json: JSONValue?) {
            guard let json, json.object != nil else { return nil }
            title = json["title"]?.text
            line = json["line"]?.text
            if title == nil, line == nil { return nil }
        }
    }

    /// What an item cites: a post by its sequence, or a member by name.
    public struct Ref: Sendable, Hashable {
        public var seq: Int?
        public var member: String?

        init?(json: JSONValue) {
            if let seq = json.int {
                self.seq = seq
                member = nil
                return
            }
            seq = json["seq"]?.int
            member = json["member"]?.text
            if seq == nil, member == nil { return nil }
        }
    }

    /// Navigation only: `open_conv`, `board_post`, `url`, `file`.
    public struct Action: Sendable, Hashable {
        public var type: String
        public var target: String
        public var label: String?

        init?(json: JSONValue) {
            guard let type = json["type"]?.text else { return nil }
            guard let target = json["target"]?.text ?? json["target"]?.int.map(String.init) else { return nil }
            self.type = type
            self.target = target
            label = json["label"]?.text
        }
    }

    public enum Severity: String, Sendable, Hashable, Comparable {
        case high, medium, low

        init(raw: String?) {
            switch raw?.lowercased() {
            case "high", "critical", "urgent": self = .high
            case "medium", "med", "normal": self = .medium
            default: self = .low
            }
        }

        private var rank: Int {
            switch self {
            case .high: 0
            case .medium: 1
            case .low: 2
            }
        }

        public static func < (lhs: Severity, rhs: Severity) -> Bool { lhs.rank < rhs.rank }
    }

    /// An attention item, milestone or risk.
    public struct Item: Sendable, Hashable, Identifiable {
        public var id: String
        public var kind: String?
        public var severity: Severity
        public var title: String
        public var why: String?
        public var short: Short?
        public var refs: [Ref]
        public var actions: [Action]

        init?(json: JSONValue, index: Int) {
            if let text = json.text {
                id = "item-\(index)"
                kind = nil
                severity = .low
                title = text
                why = nil
                short = nil
                refs = []
                actions = []
                return
            }
            guard json.object != nil else { return nil }
            short = Short(json: json["short"])
            guard let title = json["title"]?.text ?? json["text"]?.text ?? short?.title else { return nil }
            id = json["id"]?.text ?? "item-\(index)"
            kind = json["kind"]?.text?.lowercased()
            severity = Severity(raw: json["severity"]?.text)
            self.title = title
            why = json["why"]?.text ?? json["line"]?.text
            refs = (json["refs"]?.array ?? []).compactMap(Ref.init(json:))
            actions = (json["actions"]?.array ?? []).compactMap(Action.init(json:))
        }

        /// decision > failure > review > stuck > quota/error > fyi, as the narrator ranks them.
        public var kindRank: Int {
            switch kind {
            case "decision": 0
            case "failure", "failed": 1
            case "review": 2
            case "stuck", "stall": 3
            case "quota", "error": 4
            case "fyi": 6
            default: 5
            }
        }

        public var shortTitle: String { short?.title ?? title }
        public var shortLine: String? { short?.line ?? why }
    }

    public struct Workstream: Sendable, Hashable, Identifiable {
        public enum State: String, Sendable, Hashable {
            case queued, active, blocked, review, done, failed

            init(raw: String?) { self = raw.flatMap { State(rawValue: $0.lowercased()) } ?? .active }

            /// Blocked first, then active work, then what waits, then what's finished.
            public var order: Int {
                switch self {
                case .blocked, .failed: 0
                case .active, .review: 1
                case .queued: 2
                case .done: 3
                }
            }
        }

        public var id: String
        public var title: String
        public var owners: [String]
        public var state: State
        public var note: String?
        public var short: Short?
        public var refs: [Ref]

        init?(json: JSONValue, index: Int) {
            guard json.object != nil else { return nil }
            short = Short(json: json["short"])
            guard let title = json["title"]?.text ?? short?.title else { return nil }
            id = json["id"]?.text ?? "ws-\(index)"
            self.title = title
            owners = (json["owners"]?.array ?? []).compactMap(\.text)
            state = State(raw: json["state"]?.text)
            note = json["note"]?.text
            refs = (json["refs"]?.array ?? []).compactMap(Ref.init(json:))
        }
    }

    public struct Thread: Sendable, Hashable, Identifiable {
        public var id: String
        public var title: String
        public var goal: String?
        public var now: String?
        /// The workstreams and attention items that belong to this thread, by id.
        public var workstreamIDs: [String]
        public var attentionIDs: [String]
        /// Workstreams the narrator wrote inside the thread rather than at the top level.
        public var inlineWorkstreams: [Workstream]

        init?(json: JSONValue, index: Int) {
            guard json.object != nil, let title = json["title"]?.text else { return nil }
            id = json["id"]?.text ?? "t-\(index)"
            self.title = title
            goal = json["goal"]?.text
            now = json["now"]?.text
            var ids: [String] = []
            var inline: [Workstream] = []
            for (offset, entry) in (json["workstreams"]?.array ?? []).enumerated() {
                if let id = entry.text { ids.append(id) }
                else if let workstream = Workstream(json: entry, index: offset) {
                    ids.append(workstream.id)
                    inline.append(workstream)
                }
            }
            workstreamIDs = ids
            inlineWorkstreams = inline
            attentionIDs = (json["attention"]?.array ?? []).compactMap { $0.text ?? $0["id"]?.text }
        }
    }

    public struct Goal: Sendable, Hashable {
        public var title: String
        public var line: String?
    }

    public struct Phase: Sendable, Hashable {
        public var label: String
        public var index: Int
        public var total: Int
    }

    public struct Progress: Sendable, Hashable {
        public var done: Int
        public var total: Int

        public var fraction: Double { total > 0 ? min(1, max(0, Double(done) / Double(total))) : 0 }
    }

    public var version: Int
    public var asOfSeq: Int
    public var updatedAt: Date?
    public var headline: String?
    public var goal: Goal?
    public var runningSummary: String?
    public var phase: Phase?
    public var progress: Progress?
    public var now: [String: String]
    public var attention: [Item]
    public var workstreams: [Workstream]
    public var threads: [Thread]
    public var milestones: [Item]
    public var risks: [Item]

    public init?(json: JSONValue) {
        // The Mac may hand the view inside `{json: …}`, as the swarm pane's snapshot does.
        let json = json["json"]?.object != nil ? json["json"]! : json
        guard json.object != nil else { return nil }
        version = json["version"]?.int ?? 1
        asOfSeq = json["as_of_seq"]?.int ?? json["asOfSeq"]?.int ?? 0
        updatedAt = json["updated_at"]?.date ?? json["updatedAt"]?.date
        headline = json["headline"]?.text
        goal = json["goal"]?["title"]?.text.map { Goal(title: $0, line: json["goal"]?["line"]?.text) }
        runningSummary = json["running_summary"]?.text ?? json["runningSummary"]?.text
        phase = json["phase"]?["label"]?.text.map {
            Phase(label: $0, index: json["phase"]?["index"]?.int ?? 0, total: json["phase"]?["total"]?.int ?? 0)
        }
        if let done = json["progress"]?["done"]?.int, let total = json["progress"]?["total"]?.int, total > 0 {
            progress = Progress(done: done, total: total)
        } else {
            progress = nil
        }
        var now: [String: String] = [:]
        for (key, value) in json["now"]?.object ?? [:] { if let text = value.text { now[key] = text } }
        self.now = now
        func items(_ key: String) -> [Item] {
            (json[key]?.array ?? []).enumerated().compactMap { Item(json: $0.element, index: $0.offset) }
        }
        attention = items("attention")
        workstreams = (json["workstreams"]?.array ?? []).enumerated().compactMap { Workstream(json: $0.element, index: $0.offset) }
        threads = (json["threads"]?.array ?? []).enumerated().compactMap { Thread(json: $0.element, index: $0.offset) }
        milestones = items("milestones")
        risks = items("risks")
    }

    /// Attention ranked as the narrator ranks it, then by severity.
    public var rankedAttention: [Item] {
        attention.enumerated().sorted { a, b in
            if a.element.kindRank != b.element.kindRank { return a.element.kindRank < b.element.kindRank }
            if a.element.severity != b.element.severity { return a.element.severity < b.element.severity }
            return a.offset < b.offset
        }.map(\.element)
    }

    /// A thread's workstreams, whether written at the top level or inside it.
    public func workstreams(in thread: Thread) -> [Workstream] {
        let byID = Dictionary((workstreams + thread.inlineWorkstreams).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return thread.workstreamIDs.compactMap { byID[$0] }
    }

    public func attention(in thread: Thread) -> [Item] {
        let ids = Set(thread.attentionIDs)
        return rankedAttention.filter { ids.contains($0.id) }
    }

    /// Threads ordered blocked, active, queued, done by their workstreams' states.
    public var orderedThreads: [Thread] {
        threads.enumerated().sorted { a, b in
            let lhs = workstreams(in: a.element).map(\.state.order).min() ?? 1
            let rhs = workstreams(in: b.element).map(\.state.order).min() ?? 1
            return lhs != rhs ? lhs < rhs : a.offset < b.offset
        }.map(\.element)
    }

    /// Whether the narrator wrote anything worth a card.
    public var isEmpty: Bool {
        headline == nil && goal == nil && runningSummary == nil && phase == nil && progress == nil && attention.isEmpty
            && workstreams.isEmpty && threads.isEmpty && milestones.isEmpty && risks.isEmpty
    }
}

// MARK: Mentions

/// A piece of a post: plain text, or something the board links (`@name`, `@all`, `@#channel`, `#12`).
public enum SwarmToken: Sendable, Hashable {
    case text(String)
    /// A member as written, without the `@`.
    case mention(String)
    case all
    case channel(String)
    case ref(Int)
}

public enum SwarmText {
    /// Splits a post the way the board reads it: `@name` at a word start, case-insensitive; `@all`; `@#channel`;
    /// `#12` for a post. An `@` inside a word (an email address) or a `#` before letters is plain text.
    public static func tokens(_ text: String) -> [SwarmToken] {
        let chars = Array(text)
        var out: [SwarmToken] = []
        var buffer = ""
        var index = 0
        func flush() {
            if !buffer.isEmpty {
                out.append(.text(buffer))
                buffer = ""
            }
        }
        while index < chars.count {
            let char = chars[index]
            let atWordStart = index == 0 || !isWordChar(chars[index - 1])
            if char == "@", atWordStart {
                if index + 1 < chars.count, chars[index + 1] == "#" {
                    let (name, end) = readName(chars, from: index + 2)
                    if !name.isEmpty {
                        flush()
                        out.append(.channel(name))
                        index = end
                        continue
                    }
                } else {
                    let (name, end) = readName(chars, from: index + 1)
                    if !name.isEmpty {
                        flush()
                        out.append(name.lowercased() == "all" ? .all : .mention(name))
                        index = end
                        continue
                    }
                }
            } else if char == "#", atWordStart {
                var end = index + 1
                var digits = ""
                while end < chars.count, chars[end].isASCII, chars[end].isNumber, digits.count < 9 {
                    digits.append(chars[end])
                    end += 1
                }
                if !digits.isEmpty, end == chars.count || !isNameChar(chars[end]), let seq = Int(digits) {
                    flush()
                    out.append(.ref(seq))
                    index = end
                    continue
                }
            }
            buffer.append(char)
            index += 1
        }
        flush()
        return out
    }

    /// The members a post names, lowercased and once each, `@all` aside.
    public static func mentions(in tokens: [SwarmToken]) -> [String] {
        var seen: [String] = []
        for case .mention(let name) in tokens where !seen.contains(name.lowercased()) { seen.append(name.lowercased()) }
        return seen
    }

    public static func channels(in tokens: [SwarmToken]) -> [String] {
        var seen: [String] = []
        for case .channel(let name) in tokens where !seen.contains(name) { seen.append(name) }
        return seen
    }

    /// The posts a text cites by `#seq`, once each, in order.
    public static func refs(in text: String) -> [Int] {
        var seen: [Int] = []
        for case .ref(let seq) in tokens(text) where !seen.contains(seq) { seen.append(seq) }
        return seen
    }

    /// `@parser` names the numbered group `parser-1`…`parser-n`.
    public static func isGroup(_ base: String, of member: String) -> Bool {
        let base = base.lowercased(), member = member.lowercased()
        guard member.hasPrefix(base + "-") else { return false }
        let suffix = member.dropFirst(base.count + 1)
        return !suffix.isEmpty && suffix.allSatisfy { $0.isASCII && $0.isNumber }
    }

    /// The members a written name reaches: the member itself, else every member of the numbered group it names.
    public static func resolve(_ name: String, among members: [String]) -> [String] {
        let lower = name.lowercased()
        if let exact = members.first(where: { $0.lowercased() == lower }) { return [exact] }
        return members.filter { isGroup(lower, of: $0) }
    }

    static func isWordChar(_ char: Character) -> Bool { char.isLetter || char.isNumber || char == "_" }
    static func isNameChar(_ char: Character) -> Bool {
        char.isASCII && (char.isLetter || char.isNumber || char == "_" || char == "-")
    }

    private static func readName(_ chars: [Character], from start: Int) -> (String, Int) {
        var end = start
        while end < chars.count, isNameChar(chars[end]), end - start < 40 { end += 1 }
        // A name never ends with a hyphen: "@parser-" is "@parser" and a dash.
        while end > start, chars[end - 1] == "-" { end -= 1 }
        return (String(chars[start..<end]), end)
    }
}

// MARK: Graph

public enum SwarmGraph {
    /// Who mentions whom, counted from the board: a post naming a member (or its numbered group) is one edge from its
    /// author to each member named. `@all` and channel mentions add none, and nobody's edge points at themself.
    public static func edges(from messages: [SwarmMessage], members: [String]) -> [SwarmEdge] {
        var counts: [String: [String: Int]] = [:]
        let lowerMembers = Dictionary(members.map { ($0.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
        for message in messages where message.kind != .control && message.kind != .system {
            let author = message.kind == .user ? "you" : (lowerMembers[message.agent.lowercased()] ?? message.agent)
            var reached: Set<String> = []
            for mention in message.mentions {
                for target in SwarmText.resolve(mention, among: members) where target.lowercased() != author.lowercased() {
                    reached.insert(target)
                }
            }
            for target in reached { counts[author, default: [:]][target, default: 0] += 1 }
        }
        return counts.flatMap { from, targets in targets.map { SwarmEdge(from: from, to: $0.key, count: $0.value) } }
            .sorted { $0.count != $1.count ? $0.count > $1.count : ($0.from, $0.to) < ($1.from, $1.to) }
    }
}

// MARK: Live events

/// `swarm:updated` on the Mac's event bus.
public struct SwarmEvent: Sendable, Hashable {
    public enum Reason: Sendable, Hashable {
        case message, member, state, channel, title, view
        case other(String)

        init(raw: String?) {
            switch raw?.lowercased() {
            case "message": self = .message
            case "member": self = .member
            case "state": self = .state
            case "channel": self = .channel
            case "title": self = .title
            case "view": self = .view
            default: self = .other(raw ?? "")
            }
        }
    }

    public var swarmID: String
    public var coordinatorID: String?
    public var reason: Reason
    public var head: Int?
    public var message: SwarmMessage?

    public init(swarmID: String, coordinatorID: String? = nil, reason: Reason, head: Int? = nil, message: SwarmMessage? = nil) {
        self.swarmID = swarmID
        self.coordinatorID = coordinatorID
        self.reason = reason
        self.head = head
        self.message = message
    }

    public init?(json: JSONValue) {
        guard let swarmID = json["swarmId"]?.text else { return nil }
        self.init(swarmID: swarmID, coordinatorID: json["coordinatorId"]?.text, reason: Reason(raw: json["reason"]?.text),
                  head: json["head"]?.int, message: json["message"].flatMap(SwarmMessage.init(json:)))
    }
}

/// A frame on the swarm event socket.
public enum SwarmStreamEvent: Sendable, Equatable {
    case ready
    case updated(SwarmEvent)
    case error(String)

    public init?(text: String) {
        guard let json = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)) else { return nil }
        switch json["op"]?.string {
        case "ready": self = .ready
        case "event" where json["name"]?.string?.hasPrefix("swarm:") == true:
            guard let data = json["data"], let event = SwarmEvent(json: data) else { return nil }
            self = .updated(event)
        case "error": self = .error(json["message"]?.text ?? "Your Mac couldn't send swarm updates.")
        default: return nil
        }
    }
}

/// The Mac's `swarm:*` events on a socket of their own, so a Mac that refuses the pattern can't take the chat list's
/// stream down with it.
public final class SwarmEvents: Sendable {
    private let transport: SilenceLimitedSocket

    public convenience init(transport: any RemoteSocketTransport) {
        self.init(transport: transport, silenceLimit: SilenceLimitedSocket.limit)
    }

    init(transport: any RemoteSocketTransport, silenceLimit: Duration) {
        self.transport = SilenceLimitedSocket(transport, limit: silenceLimit)
    }

    public var events: AsyncThrowingStream<SwarmStreamEvent, any Error> {
        let transport = transport
        return AsyncThrowingStream { continuation in
            let reader = Task {
                do {
                    while !Task.isCancelled {
                        let text = try await transport.receive()
                        if let event = SwarmStreamEvent(text: text) { continuation.yield(event) }
                        else if RemoteSessionEvent.isPing(text) { transport.arm() }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : error)
                }
            }
            continuation.onTermination = { _ in
                reader.cancel()
                transport.close()
            }
        }
    }

    public func close() { transport.close() }
}

// MARK: Calls

public extension RemoteError {
    /// The Mac has no swarms to offer: it doesn't list `swarm-v1`, or it refused the procedure.
    var offersNoSwarm: Bool { code == "UNSUPPORTED" || code == "NOT_FOUND" || isUnsupported }
}

public extension RemoteControl {
    static let swarmEventsQuery = [URLQueryItem(name: "pattern", value: "swarm:*"), URLQueryItem(name: "ready", value: "1")]

    /// Every swarm on the Mac, newest first (`swarm.list`).
    /// The Mac's swarms (`swarm.list`): those in use, or with `archived` only the archived ones.
    func swarmList(archived: Bool = false, host: String) async throws -> [SwarmSummary] {
        let result = try await call("swarm.list", host: host, input: archived ? ["archived": true] : [:], requiring: .swarm)
        let swarms = (result["swarms"]?.array ?? result.array ?? []).compactMap(SwarmSummary.init(json:))
        // A Mac from before archiving ignores the flag and answers with the swarms in use: none of those is archived.
        return archived ? swarms.filter(\.isArchived) : swarms.filter { !$0.isArchived }
    }

    /// One swarm with its roster, channels, Overview and mention graph (`swarm.get`).
    func swarmDetail(_ swarmID: String, host: String) async throws -> SwarmDetail {
        let result = try await call("swarm.get", host: host, input: ["swarmId": .string(swarmID)], requiring: .swarm)
        guard let detail = SwarmDetail(json: result) else {
            throw RemoteError(code: "NOT_FOUND", message: "That swarm isn’t on your Mac anymore.")
        }
        return detail
    }

    /// A page of the board: after `since`, before `before`, or the newest `limit` posts (`swarm.board`).
    func swarmBoard(_ swarmID: String, since: Int? = nil, before: Int? = nil, limit: Int? = nil, channel: String? = nil,
                    host: String) async throws -> SwarmBoardPage {
        var input: [String: JSONValue] = ["swarmId": .string(swarmID)]
        if let since { input["since"] = .number(Double(since)) }
        if let before { input["before"] = .number(Double(before)) }
        if let limit { input["limit"] = .number(Double(min(500, max(1, limit)))) }
        if let channel { input["channel"] = .string(channel) }
        return SwarmBoardPage(json: try await call("swarm.board", host: host, input: .object(input), requiring: .swarm))
    }

    /// Makes a chat the coordinator of a new swarm (or continues its swarm) and starts its turn (`swarm.start`). With no
    /// chat, the Mac makes one.
    func swarmStart(prompt: String, sessionID: String? = nil, title: String? = nil, host: String,
                    context: String? = nil, attachments: [RemoteAttachment] = []) async throws -> SwarmStartResult {
        var input: [String: JSONValue] = ["prompt": .string(prompt)]
        if let sessionID { input["sessionId"] = .string(sessionID) }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { input["title"] = .string(title) }
        if context != nil || !attachments.isEmpty {
            input["message"] = RemoteMessage.prompt(context ?? prompt, attachments: attachments)
        }
        let result = try await call("swarm.start", host: host, input: .object(input), requiring: .swarm)
        guard let swarmID = result["swarmId"]?.text else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac started the swarm but sent back something unexpected.")
        }
        return SwarmStartResult(swarmID: swarmID, sessionID: result["sessionId"]?.text ?? sessionID ?? "",
                                created: result["created"]?.bool ?? true)
    }

    /// Retires a member, or every member of the numbered group a base name reaches (`swarm.kill`). Its worktree branch stays.
    @discardableResult
    func swarmKill(_ swarmID: String, name: String, host: String) async throws -> [String] {
        let result = try await call("swarm.kill", host: host, input: ["swarmId": .string(swarmID), "name": .string(name)], requiring: .swarm)
        return (result["killed"]?.array ?? []).compactMap(\.text)
    }

    /// Moves a member to another model (`swarm.setModel`).
    @discardableResult
    func swarmSetModel(_ swarmID: String, name: String, model: RemoteModelSelection, host: String) async throws -> RemoteModelSelection? {
        let result = try await call("swarm.setModel", host: host, input: [
            "swarmId": .string(swarmID), "name": .string(name), "provider": .string(model.provider), "modelId": .string(model.modelId),
        ], requiring: .swarm)
        return RemoteModelSelection(json: result["model"]) ?? model
    }

    /// Wakes a parked or stopped member (`swarm.wake`).
    @discardableResult
    func swarmWake(_ swarmID: String, name: String, host: String) async throws -> Bool {
        let result = try await call("swarm.wake", host: host, input: ["swarmId": .string(swarmID), "name": .string(name)], requiring: .swarm)
        return result["woke"]?.bool ?? true
    }

    /// Stops every member's run (`swarm.stop`).
    @discardableResult
    func swarmStop(_ swarmID: String, host: String) async throws -> [String] {
        let result = try await call("swarm.stop", host: host, input: ["swarmId": .string(swarmID)], requiring: .swarm)
        return (result["stopped"]?.array ?? []).compactMap(\.text)
    }

    @discardableResult
    func swarmRename(_ swarmID: String, title: String, host: String) async throws -> String {
        let result = try await call("swarm.rename", host: host, input: ["swarmId": .string(swarmID), "title": .string(title)], requiring: .swarm)
        return result["title"]?.text ?? title
    }

    /// Hides a swarm from the list (`swarm.archive`). It stops; nothing is deleted.
    func swarmArchive(_ swarmID: String, host: String) async throws {
        _ = try await call("swarm.archive", host: host, input: ["swarmId": .string(swarmID)], requiring: .swarm)
    }

    /// Brings an archived swarm back, still stopped (`swarm.unarchive`). The Mac refuses with `CONFLICT` while one of its
    /// chats is in another swarm.
    func swarmUnarchive(_ swarmID: String, host: String) async throws {
        _ = try await call("swarm.unarchive", host: host, input: ["swarmId": .string(swarmID)], requiring: .swarm)
    }

    /// The swarm a chat belongs to, if any. Nil for a chat in none, and on a Mac without swarms.
    func swarmForSession(_ sessionID: String, host: String) async throws -> SwarmMembership? {
        do {
            let result = try await call("swarm.forSession", host: host, input: ["sessionId": .string(sessionID)], requiring: .swarm)
            return SwarmMembership(json: result)
        } catch let error as RemoteError where error.offersNoSwarm {
            return nil
        }
    }

    func swarmEventsRequest(host: String) async throws -> URLRequest {
        try await socketRequest(path: "remote/hosts/\(host)/ws/event-bus", queryItems: Self.swarmEventsQuery)
    }

    /// The Mac's `swarm:*` events, on their own stream. Only for a Mac that lists `swarm-events-v1`: a relay without the
    /// `swarm:*` pattern ends the whole sealed channel for this socket, so callers check `RemoteFeature.swarmEvents` first.
    func swarmEvents(host: String) async throws -> SwarmEvents {
        var query = URLComponents()
        query.queryItems = Self.swarmEventsQuery
        return SwarmEvents(transport: try await socket(host: host, path: "/ws/event-bus?\(query.percentEncodedQuery ?? "pattern=swarm:*&ready=1")", shared: true) {
            try await self.swarmEventsRequest(host: host)
        })
    }
}
