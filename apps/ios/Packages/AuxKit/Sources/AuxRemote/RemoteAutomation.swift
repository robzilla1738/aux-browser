import Foundation

private func parseAutomationDate(_ value: JSONValue?) -> Date? {
    if let number = value?.double, number.isFinite, number > 0 {
        return Date(timeIntervalSince1970: number > 1e11 ? number / 1000 : number)
    }
    return value?.date
}

// MARK: - Context Message Controls (Pin / Exclude)

/// Per-message context controls (`pinned` / `excluded`) persisted on a Mac chat (`sessions.contextUsage`, `sessions.setMessageControl`).
public struct RemoteMessageControls: Sendable, Equatable, Hashable {
    public var pinned: [String]
    public var excluded: [String]

    public static let empty = RemoteMessageControls(pinned: [], excluded: [])

    public init(pinned: [String] = [], excluded: [String] = []) {
        let cleanPinned = Self.dedupe(pinned)
        let pinnedSet = Set(cleanPinned)
        self.pinned = cleanPinned
        self.excluded = Self.dedupe(excluded).filter { !pinnedSet.contains($0) }
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        let pinned = (json["pinned"]?.array ?? []).compactMap(\.text)
        let excluded = (json["excluded"]?.array ?? []).compactMap(\.text)
        self.init(pinned: pinned, excluded: excluded)
    }

    public var isEmpty: Bool { pinned.isEmpty && excluded.isEmpty }

    /// Canonical message control key matching Mac `compaction.ts` (`ts:<epochMs>` whenever a timestamp is present,
    /// falling back to `messageID` only when no timestamp exists). Mac `messagesForAgentContext` returns raw
    /// `{role, content, timestamp}` rows without JSONL byte-offset IDs, so `ts:<epochMs>` matches reliably.
    public static func key(messageID: String?, timestampMs: Int?) -> String? {
        if let timestampMs, timestampMs >= 0 { return "ts:\(timestampMs)" }
        if let id = messageID?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty { return id }
        return nil
    }

    /// Returns the exact stored key in `keys` matching this message under Mac `matchesMessageControlKey`
    /// (`ts:<ms>`, `<ms>`, `<role>:<ms>`, then `messageID`), so clearing a Mac-created control removes that key.
    public func matchedKey(in keys: [String], messageID: String?, timestampMs: Int?, role: String? = nil) -> String? {
        guard !keys.isEmpty else { return nil }
        let set = Set(keys)
        if let timestampMs, timestampMs >= 0 {
            let tsKey = "ts:\(timestampMs)"
            if set.contains(tsKey) { return tsKey }
            let rawTs = String(timestampMs)
            if set.contains(rawTs) { return rawTs }
            if let role, !role.isEmpty {
                let roleKey = "\(role):\(timestampMs)"
                if set.contains(roleKey) { return roleKey }
            }
        }
        if let id = messageID?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty, set.contains(id) {
            return id
        }
        return nil
    }

    public func matchedPinnedKey(messageID: String?, timestampMs: Int?, role: String? = nil) -> String? {
        matchedKey(in: pinned, messageID: messageID, timestampMs: timestampMs, role: role)
    }

    public func matchedExcludedKey(messageID: String?, timestampMs: Int?, role: String? = nil) -> String? {
        matchedKey(in: excluded, messageID: messageID, timestampMs: timestampMs, role: role)
    }

    /// Matches any key representation recognized by Mac `matchesMessageControlKey`.
    public func contains(_ keys: [String], messageID: String?, timestampMs: Int?, role: String? = nil) -> Bool {
        matchedKey(in: keys, messageID: messageID, timestampMs: timestampMs, role: role) != nil
    }

    public func isPinned(messageID: String?, timestampMs: Int?, role: String? = nil) -> Bool {
        contains(pinned, messageID: messageID, timestampMs: timestampMs, role: role)
    }

    public func isExcluded(messageID: String?, timestampMs: Int?, role: String? = nil) -> Bool {
        contains(excluded, messageID: messageID, timestampMs: timestampMs, role: role)
    }

    /// Returns a copy updated with a pin/exclude toggle for `key` (mutually exclusive, matching Mac).
    public func applying(key: String, pinned setPinned: Bool? = nil, excluded setExcluded: Bool? = nil) -> RemoteMessageControls {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return self }
        var nextPinned = pinned
        var nextExcluded = excluded
        if setPinned == true {
            if !nextPinned.contains(trimmed) { nextPinned.append(trimmed) }
            nextExcluded.removeAll { $0 == trimmed }
        } else if setPinned == false {
            nextPinned.removeAll { $0 == trimmed }
        }
        if setExcluded == true {
            if !nextExcluded.contains(trimmed) { nextExcluded.append(trimmed) }
            nextPinned.removeAll { $0 == trimmed }
        } else if setExcluded == false {
            nextExcluded.removeAll { $0 == trimmed }
        }
        return RemoteMessageControls(pinned: nextPinned, excluded: nextExcluded)
    }

    private static func dedupe(_ values: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in values {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            out.append(trimmed)
        }
        return out
    }
}

public struct RemoteMessageControlResult: Sendable, Equatable, Hashable {
    public var sessionID: String
    public var messageKey: String
    public var pinned: Bool
    public var excluded: Bool
    public var controls: RemoteMessageControls

    public init(sessionID: String, messageKey: String, pinned: Bool, excluded: Bool, controls: RemoteMessageControls) {
        self.sessionID = sessionID
        self.messageKey = messageKey
        self.pinned = pinned
        self.excluded = excluded
        self.controls = controls
    }

    public init?(json: JSONValue) {
        guard let sessionID = json["sessionId"]?.text,
              let messageKey = json["messageKey"]?.text else { return nil }
        let controls = RemoteMessageControls(json: json["controls"]) ?? .empty
        self.init(
            sessionID: sessionID,
            messageKey: messageKey,
            pinned: json["pinned"]?.bool ?? controls.pinned.contains(messageKey),
            excluded: json["excluded"]?.bool ?? controls.excluded.contains(messageKey),
            controls: controls
        )
    }
}

// MARK: - Swarm Board Interactive Controls (swarm.post, swarm.addMember)

public struct RemoteSwarmPostResult: Sendable, Equatable, Hashable {
    public var message: SwarmMessage
    public var head: Int

    public init(message: SwarmMessage, head: Int) {
        self.message = message
        self.head = head
    }

    public init?(json: JSONValue) {
        guard let message = json["message"].flatMap(SwarmMessage.init(json:)) else { return nil }
        self.init(message: message, head: json["head"]?.int ?? message.seq)
    }
}

public enum RemoteSwarmWorkspaceMode: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
    case inherit
    case share
    case branch

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .inherit: "Shared workspace"
        case .share: "Own worktree"
        case .branch: "Isolated branch"
        }
    }

    public var detail: String {
        switch self {
        case .inherit: "Reads and works in the swarm's current folder."
        case .share: "Own working copy of the repository for parallel edits."
        case .branch: "Isolated clone and branch."
        }
    }
}

public struct RemoteSwarmWorkspaceInfo: Sendable, Equatable, Hashable {
    public var mode: String
    public var path: String?
    public var branch: String?

    public init(mode: String, path: String? = nil, branch: String? = nil) {
        self.mode = mode
        self.path = path
        self.branch = branch
    }

    public init?(json: JSONValue) {
        guard let mode = json["mode"]?.text else { return nil }
        self.init(mode: mode, path: json["path"]?.text, branch: json["branch"]?.text)
    }
}

public struct RemoteSwarmAddMemberResult: Sendable, Equatable, Hashable {
    public var added: [String]
    public var branches: [String: String]
    public var workspaces: [String: RemoteSwarmWorkspaceInfo]
    public var head: Int

    public init(added: [String], branches: [String: String] = [:], workspaces: [String: RemoteSwarmWorkspaceInfo] = [:], head: Int = 0) {
        self.added = added
        self.branches = branches
        self.workspaces = workspaces
        self.head = head
    }

    public init?(json: JSONValue) {
        let added = (json["added"]?.array ?? []).compactMap(\.text)
        guard !added.isEmpty else { return nil }
        var branches: [String: String] = [:]
        if let object = json["branches"]?.object {
            for (k, v) in object { if let text = v.text { branches[k] = text } }
        }
        var workspaces: [String: RemoteSwarmWorkspaceInfo] = [:]
        if let object = json["workspaces"]?.object {
            for (k, v) in object { if let info = RemoteSwarmWorkspaceInfo(json: v) { workspaces[k] = info } }
        }
        self.init(added: added, branches: branches, workspaces: workspaces, head: json["head"]?.int ?? 0)
    }
}

// MARK: - Proactive Routine Triggers & Heartbeat

public struct RemoteRoutineChannelDelivery: Sendable, Equatable, Hashable {
    public enum Platform: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
        case slack
        case telegram
        case discord

        public var id: String { rawValue }
        public var label: String {
            switch self {
            case .slack: "Slack"
            case .telegram: "Telegram"
            case .discord: "Discord"
            }
        }
    }

    public var enabled: Bool
    public var connectionID: String
    public var transportThreadID: String
    public var transportChannelID: String?
    public var platform: Platform?

    public init(enabled: Bool = true, connectionID: String, transportThreadID: String,
                transportChannelID: String? = nil, platform: Platform? = nil) {
        self.enabled = enabled
        self.connectionID = connectionID
        self.transportThreadID = transportThreadID
        self.transportChannelID = transportChannelID
        self.platform = platform
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        guard let connectionID = json["connectionId"]?.text,
              let threadID = json["transportThreadId"]?.text else { return nil }
        self.init(
            enabled: json["enabled"]?.bool ?? true,
            connectionID: connectionID,
            transportThreadID: threadID,
            transportChannelID: json["transportChannelId"]?.text,
            platform: json["platform"]?.text.flatMap { Platform(rawValue: $0.lowercased()) }
        )
    }

    public var json: JSONValue {
        var out: [String: JSONValue] = [
            "enabled": .bool(enabled),
            "connectionId": .string(connectionID),
            "transportThreadId": .string(transportThreadID),
        ]
        if let transportChannelID, !transportChannelID.isEmpty {
            out["transportChannelId"] = .string(transportChannelID)
        }
        if let platform {
            out["platform"] = .string(platform.rawValue)
        }
        return .object(out)
    }
}

public struct RemoteRoutineTriggers: Sendable, Equatable, Hashable {
    public struct Webhook: Sendable, Equatable, Hashable {
        public var enabled: Bool
        public var secret: String?
        public var url: String

        public init(enabled: Bool = false, secret: String? = nil, url: String = "") {
            self.enabled = enabled
            self.secret = secret
            self.url = url
        }

        public init(json: JSONValue?) {
            self.init(
                enabled: json?["enabled"]?.bool ?? false,
                secret: json?["secret"]?.text,
                url: json?["url"]?.text ?? ""
            )
        }
    }

    public struct FileWatch: Sendable, Equatable, Hashable {
        public var enabled: Bool
        public var cwd: String
        public var patterns: [String]
        public var debounceMs: Int

        public init(enabled: Bool = true, cwd: String, patterns: [String], debounceMs: Int = 1500) {
            self.enabled = enabled
            self.cwd = cwd
            self.patterns = patterns
            self.debounceMs = debounceMs
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json, let cwd = json["cwd"]?.text else { return nil }
            let patterns = (json["patterns"]?.array ?? []).compactMap(\.text)
            self.init(
                enabled: json["enabled"]?.bool ?? true,
                cwd: cwd,
                patterns: patterns,
                debounceMs: max(100, json["debounceMs"]?.int ?? 1500)
            )
        }

        public var json: JSONValue {
            .object([
                "enabled": .bool(enabled),
                "cwd": .string(cwd),
                "patterns": .array(patterns.map { .string($0) }),
                "debounceMs": .number(Double(debounceMs)),
            ])
        }
    }

    public enum GitEventKind: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
        case commit
        case branch
        case merge

        public var id: String { rawValue }
        public var label: String {
            switch self {
            case .commit: "Commit"
            case .branch: "Branch change"
            case .merge: "Merge"
            }
        }
    }

    public struct GitEvent: Sendable, Equatable, Hashable {
        public var enabled: Bool
        public var cwd: String
        public var events: [GitEventKind]
        public var pollIntervalMs: Int

        public init(enabled: Bool = true, cwd: String, events: [GitEventKind], pollIntervalMs: Int = 10_000) {
            self.enabled = enabled
            self.cwd = cwd
            self.events = events
            self.pollIntervalMs = pollIntervalMs
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json, let cwd = json["cwd"]?.text else { return nil }
            let events = (json["events"]?.array ?? []).compactMap { $0.text.flatMap { GitEventKind(rawValue: $0.lowercased()) } }
            self.init(
                enabled: json["enabled"]?.bool ?? true,
                cwd: cwd,
                events: events,
                pollIntervalMs: max(1_000, json["pollIntervalMs"]?.int ?? 10_000)
            )
        }

        public var json: JSONValue {
            .object([
                "enabled": .bool(enabled),
                "cwd": .string(cwd),
                "events": .array(events.map { .string($0.rawValue) }),
                "pollIntervalMs": .number(Double(pollIntervalMs)),
            ])
        }
    }

    public var routineID: String
    public var webhook: Webhook
    public var fileWatch: FileWatch?
    public var gitEvent: GitEvent?
    public var channelDelivery: RemoteRoutineChannelDelivery?

    public init(routineID: String, webhook: Webhook = Webhook(), fileWatch: FileWatch? = nil,
                gitEvent: GitEvent? = nil, channelDelivery: RemoteRoutineChannelDelivery? = nil) {
        self.routineID = routineID
        self.webhook = webhook
        self.fileWatch = fileWatch
        self.gitEvent = gitEvent
        self.channelDelivery = channelDelivery
    }

    public init?(json: JSONValue) {
        guard let routineID = json["routineId"]?.text else { return nil }
        self.init(
            routineID: routineID,
            webhook: Webhook(json: json["webhook"]),
            fileWatch: FileWatch(json: json["fileWatch"]),
            gitEvent: GitEvent(json: json["gitEvent"]),
            channelDelivery: RemoteRoutineChannelDelivery(json: json["channelDelivery"])
        )
    }

    public var activeSummary: String {
        var parts: [String] = []
        if webhook.enabled { parts.append("Webhook") }
        if fileWatch?.enabled == true { parts.append("File watch") }
        if gitEvent?.enabled == true { parts.append("Git") }
        if channelDelivery?.enabled == true { parts.append(channelDelivery?.platform?.label ?? "Channel") }
        return parts.isEmpty ? "Schedule only" : parts.joined(separator: " · ")
    }
}

public struct RemoteHeartbeatConfig: Sendable, Equatable, Hashable {
    public struct ActiveHours: Sendable, Equatable, Hashable {
        public var start: String
        public var end: String

        public init(start: String, end: String) {
            self.start = start
            self.end = end
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json,
                  let start = json["start"]?.text,
                  let end = json["end"]?.text else { return nil }
            self.init(start: start, end: end)
        }

        public var json: JSONValue {
            .object(["start": .string(start), "end": .string(end)])
        }
    }

    public enum Status: String, Sendable, Equatable, Hashable {
        case ok
        case alert
        case error
        case skipped
    }

    public var enabled: Bool
    public var intervalMs: Int
    public var activeHours: ActiveHours?
    public var channelDelivery: RemoteRoutineChannelDelivery?
    public var filePath: String?
    public var exists: Bool
    public var content: String
    public var lastRunAt: Date?
    public var lastStatus: Status?
    public var lastSummary: String?

    public init(enabled: Bool = false, intervalMs: Int = 1_800_000, activeHours: ActiveHours? = nil,
                channelDelivery: RemoteRoutineChannelDelivery? = nil, filePath: String? = nil,
                exists: Bool = false, content: String = "", lastRunAt: Date? = nil,
                lastStatus: Status? = nil, lastSummary: String? = nil) {
        self.enabled = enabled
        self.intervalMs = intervalMs
        self.activeHours = activeHours
        self.channelDelivery = channelDelivery
        self.filePath = filePath
        self.exists = exists
        self.content = content
        self.lastRunAt = lastRunAt
        self.lastStatus = lastStatus
        self.lastSummary = lastSummary
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        self.init(
            enabled: json["enabled"]?.bool ?? false,
            intervalMs: max(60_000, json["intervalMs"]?.int ?? 1_800_000),
            activeHours: ActiveHours(json: json["activeHours"]),
            channelDelivery: RemoteRoutineChannelDelivery(json: json["channelDelivery"]),
            filePath: json["filePath"]?.text,
            exists: json["exists"]?.bool ?? false,
            content: json["content"]?.string ?? "",
            lastRunAt: parseAutomationDate(json["lastRunAt"]),
            lastStatus: json["lastStatus"]?.text.flatMap { Status(rawValue: $0.lowercased()) },
            lastSummary: json["lastSummary"]?.text
        )
    }

    public var intervalMinutes: Int {
        max(1, Int((Double(intervalMs) / 60_000).rounded()))
    }
}

public struct RemoteHeartbeatRunResult: Sendable, Equatable, Hashable {
    public var ran: Bool
    public var status: RemoteHeartbeatConfig.Status
    public var summary: String
    public var sessionID: String?
    public var ranAt: Date?

    public init(ran: Bool, status: RemoteHeartbeatConfig.Status, summary: String, sessionID: String? = nil, ranAt: Date? = nil) {
        self.ran = ran
        self.status = status
        self.summary = summary
        self.sessionID = sessionID
        self.ranAt = ranAt
    }

    public init(json: JSONValue) {
        self.init(
            ran: json["ran"]?.bool ?? false,
            status: json["status"]?.text.flatMap { RemoteHeartbeatConfig.Status(rawValue: $0.lowercased()) } ?? .ok,
            summary: json["summary"]?.text ?? "",
            sessionID: json["sessionId"]?.text,
            ranAt: parseAutomationDate(json["ranAt"])
        )
    }
}

// MARK: - Custom Workspace Tools (code.customTools, code.setCustomToolsTrust)

public enum RemoteCustomToolsTrustStatus: String, Sendable, Equatable, Hashable {
    case trusted
    case owner
    case untrusted

    public var isTrusted: Bool { self == .trusted || self == .owner }

    public var label: String {
        switch self {
        case .trusted: "Trusted"
        case .owner: "Owner workspace"
        case .untrusted: "Untrusted"
        }
    }
}

public enum RemoteCustomToolSource: String, Sendable, Equatable, Hashable {
    case aux
    case opencode
    case global

    public var label: String {
        switch self {
        case .aux: ".aux/tools"
        case .opencode: ".opencode/tools"
        case .global: "Global"
        }
    }
}

public struct RemoteCustomTool: Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var filePath: String
    public var source: RemoteCustomToolSource
    public var description: String?
    public var trusted: Bool
    public var error: String?

    public var id: String { "\(source.rawValue)::\(filePath)::\(name)" }

    public init(name: String, filePath: String, source: RemoteCustomToolSource, description: String? = nil,
                trusted: Bool = false, error: String? = nil) {
        self.name = name
        self.filePath = filePath
        self.source = source
        self.description = description
        self.trusted = trusted
        self.error = error
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text, !name.isEmpty else { return nil }
        let source = json["source"]?.text.flatMap { RemoteCustomToolSource(rawValue: $0.lowercased()) } ?? .aux
        self.init(
            name: name,
            filePath: json["filePath"]?.text ?? name,
            source: source,
            description: json["description"]?.text,
            trusted: json["trusted"]?.bool ?? false,
            error: json["error"]?.text
        )
    }
}

public struct RemoteCustomToolsResult: Sendable, Equatable, Hashable {
    public var cwd: String?
    public var trustStatus: RemoteCustomToolsTrustStatus
    public var fingerprint: String
    public var tools: [RemoteCustomTool]

    public init(cwd: String? = nil, trustStatus: RemoteCustomToolsTrustStatus, fingerprint: String = "",
                tools: [RemoteCustomTool] = []) {
        self.cwd = cwd
        self.trustStatus = trustStatus
        self.fingerprint = fingerprint
        self.tools = tools
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        let trustStatus = json["trustStatus"]?.text.flatMap { RemoteCustomToolsTrustStatus(rawValue: $0.lowercased()) } ?? .untrusted
        self.init(
            cwd: json["cwd"]?.text,
            trustStatus: trustStatus,
            fingerprint: json["fingerprint"]?.text ?? "",
            tools: (json["tools"]?.array ?? []).compactMap(RemoteCustomTool.init(json:))
        )
    }

    public var hasWorkspaceTools: Bool {
        tools.contains { $0.source != .global }
    }
}

public struct RemoteCustomToolsTrustUpdate: Sendable, Equatable, Hashable {
    public var cwd: String
    public var trusted: Bool
    public var fingerprint: String

    public init(cwd: String, trusted: Bool, fingerprint: String) {
        self.cwd = cwd
        self.trusted = trusted
        self.fingerprint = fingerprint
    }

    public init(json: JSONValue) {
        self.init(
            cwd: json["cwd"]?.text ?? "",
            trusted: json["trusted"]?.bool ?? false,
            fingerprint: json["fingerprint"]?.text ?? ""
        )
    }
}

// MARK: - Warm CLI Process Pool (models.providerCliPoolStatus, models.providerCliRecycleWarm)

public struct RemoteCliPoolProcess: Sendable, Equatable, Hashable, Identifiable {
    public enum State: String, Sendable, Equatable, Hashable {
        case busy
        case idle
    }

    public enum Kind: String, Sendable, Equatable, Hashable {
        case warm
        case openCodeServer = "opencode-server"

        public var label: String {
            switch self {
            case .warm: "Warm CLI"
            case .openCodeServer: "OpenCode server"
            }
        }
    }

    public var pid: Int
    public var provider: String
    public var cliID: String
    public var driver: String
    public var kind: Kind
    public var sessionID: String?
    public var cwd: String?
    public var model: String?
    public var effort: String?
    public var state: State
    public var startedAt: Date?
    public var uptimeMs: Int
    public var rssBytes: Int?
    public var mcpStatus: String

    public var id: String { "\(kind.rawValue)-\(pid)" }

    public init(pid: Int, provider: String, cliID: String, driver: String, kind: Kind = .warm,
                sessionID: String? = nil, cwd: String? = nil, model: String? = nil, effort: String? = nil,
                state: State = .idle, startedAt: Date? = nil, uptimeMs: Int = 0, rssBytes: Int? = nil,
                mcpStatus: String = "none") {
        self.pid = pid
        self.provider = provider
        self.cliID = cliID
        self.driver = driver
        self.kind = kind
        self.sessionID = sessionID
        self.cwd = cwd
        self.model = model
        self.effort = effort
        self.state = state
        self.startedAt = startedAt
        self.uptimeMs = uptimeMs
        self.rssBytes = rssBytes
        self.mcpStatus = mcpStatus
    }

    public init?(json: JSONValue) {
        guard let pid = json["pid"]?.int, pid > 0 else { return nil }
        let kind = json["kind"]?.text.flatMap { Kind(rawValue: $0.lowercased()) } ?? .warm
        let state = json["state"]?.text.flatMap { State(rawValue: $0.lowercased()) } ?? .idle
        self.init(
            pid: pid,
            provider: json["provider"]?.text ?? json["cliId"]?.text ?? "cli",
            cliID: json["cliId"]?.text ?? json["provider"]?.text ?? "cli",
            driver: json["driver"]?.text ?? "unknown",
            kind: kind,
            sessionID: json["sessionId"]?.text,
            cwd: json["cwd"]?.text,
            model: json["model"]?.text,
            effort: json["effort"]?.text,
            state: state,
            startedAt: parseAutomationDate(json["startedAt"]),
            uptimeMs: max(0, json["uptimeMs"]?.int ?? 0),
            rssBytes: json["rssBytes"]?.int,
            mcpStatus: json["mcpStatus"]?.text ?? "none"
        )
    }

    public var formattedRss: String? {
        guard let rssBytes, rssBytes > 0 else { return nil }
        return ByteCountFormatter.string(fromByteCount: Int64(rssBytes), countStyle: .memory)
    }

    public var formattedUptime: String {
        let seconds = max(0, uptimeMs / 1000)
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        let remMin = minutes % 60
        return remMin > 0 ? "\(hours)h \(remMin)m" : "\(hours)h"
    }
}

public struct RemoteCliPoolSummary: Sendable, Equatable, Hashable {
    public var total: Int
    public var busy: Int
    public var idle: Int
    public var totalRssBytes: Int

    public init(total: Int = 0, busy: Int = 0, idle: Int = 0, totalRssBytes: Int = 0) {
        self.total = total
        self.busy = busy
        self.idle = idle
        self.totalRssBytes = totalRssBytes
    }

    public init(json: JSONValue?, processes: [RemoteCliPoolProcess]) {
        let busyCount = processes.filter { $0.state == .busy }.count
        let rssSum = processes.reduce(0) { $0 + ($1.rssBytes ?? 0) }
        self.init(
            total: json?["total"]?.int ?? processes.count,
            busy: json?["busy"]?.int ?? busyCount,
            idle: json?["idle"]?.int ?? max(0, processes.count - busyCount),
            totalRssBytes: json?["totalRssBytes"]?.int ?? rssSum
        )
    }

    public var formattedTotalRss: String {
        ByteCountFormatter.string(fromByteCount: Int64(max(0, totalRssBytes)), countStyle: .memory)
    }
}

public struct RemoteCliPoolStatus: Sendable, Equatable, Hashable {
    public var processes: [RemoteCliPoolProcess]
    public var summary: RemoteCliPoolSummary

    public init(processes: [RemoteCliPoolProcess] = [], summary: RemoteCliPoolSummary? = nil) {
        self.processes = processes
        self.summary = summary ?? RemoteCliPoolSummary(json: nil, processes: processes)
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        let processes = (json["processes"]?.array ?? []).compactMap(RemoteCliPoolProcess.init(json:))
        self.init(processes: processes, summary: RemoteCliPoolSummary(json: json["summary"], processes: processes))
    }
}

public struct RemoteCliRecycleResult: Sendable, Equatable, Hashable {
    public var recycled: Int
    public var pids: [Int]

    public init(recycled: Int, pids: [Int]) {
        self.recycled = recycled
        self.pids = pids
    }

    public init(json: JSONValue) {
        let pids = (json["pids"]?.array ?? []).compactMap(\.int)
        self.init(recycled: json["recycled"]?.int ?? pids.count, pids: pids)
    }
}

// MARK: - RemoteControl Automation Calls

public extension RemoteControl {
    /// Pins or excludes a specific message from context compaction / active context (`sessions.setMessageControl`).
    func setMessageControl(in session: String, messageKey: String? = nil, timestamp: Int? = nil,
                           pinned: Bool? = nil, excluded: Bool? = nil, host: String) async throws -> RemoteMessageControlResult {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let messageKey, !messageKey.isEmpty { input["messageKey"] = .string(messageKey) }
        if let timestamp { input["timestamp"] = .number(Double(timestamp)) }
        if let pinned { input["pinned"] = .bool(pinned) }
        if let excluded { input["excluded"] = .bool(excluded) }
        let result = try await call("sessions.setMessageControl", host: host, input: .object(input))
        guard let parsed = RemoteMessageControlResult(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac updated the message control but sent back an unexpected reply.")
        }
        return parsed
    }

    /// Posts a message directly to the swarm board as `'you'`, waking any `@member` / `@all` mentions (`swarm.post`).
    func swarmPost(_ swarmID: String, text: String, channel: String? = nil, host: String) async throws -> RemoteSwarmPostResult {
        var input: [String: JSONValue] = ["swarmId": .string(swarmID), "text": .string(text)]
        if let channel, !channel.isEmpty { input["channel"] = .string(channel) }
        let result = try await call("swarm.post", host: host, input: .object(input), requiring: .swarm)
        guard let parsed = RemoteSwarmPostResult(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac posted to the board but sent back an unexpected reply.")
        }
        return parsed
    }

    /// Adds a new worker directly to an existing swarm (`swarm.addMember`).
    func swarmAddMember(_ swarmID: String, name: String, brief: String, model: String? = nil,
                        provider: String? = nil, workspace: RemoteSwarmWorkspaceMode? = nil,
                        channels: [String]? = nil, fork: String? = nil, host: String) async throws -> RemoteSwarmAddMemberResult {
        var input: [String: JSONValue] = [
            "swarmId": .string(swarmID),
            "name": .string(name),
            "brief": .string(brief),
        ]
        if let model, !model.isEmpty { input["model"] = .string(model) }
        if let provider, !provider.isEmpty { input["provider"] = .string(provider) }
        if let workspace { input["workspace"] = .string(workspace.rawValue) }
        if let channels, !channels.isEmpty { input["channels"] = .array(channels.map { .string($0) }) }
        if let fork, !fork.isEmpty { input["fork"] = .string(fork) }
        let result = try await call("swarm.addMember", host: host, input: .object(input), requiring: .swarm)
        guard let parsed = RemoteSwarmAddMemberResult(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac added the worker but sent back an unexpected reply.")
        }
        return parsed
    }

    /// Reads event-driven triggers & channel delivery for a routine (`routines.getTriggers`). Nil on older Macs.
    func routineTriggers(routineID: String, host: String) async throws -> RemoteRoutineTriggers? {
        do {
            return RemoteRoutineTriggers(json: try await call("routines.getTriggers", host: host, input: ["routineId": .string(routineID)]))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Updates event-driven triggers & channel delivery for a routine (`routines.setTriggers`).
    func setRoutineTriggers(routineID: String,
                            webhookEnabled: Bool? = nil, rotateWebhookSecret: Bool = false, webhookSecret: String? = nil,
                            fileWatch: RemoteRoutineTriggers.FileWatch? = nil, clearFileWatch: Bool = false,
                            gitEvent: RemoteRoutineTriggers.GitEvent? = nil, clearGitEvent: Bool = false,
                            channelDelivery: RemoteRoutineChannelDelivery? = nil, clearChannelDelivery: Bool = false,
                            host: String) async throws -> RemoteRoutineTriggers {
        var input: [String: JSONValue] = ["routineId": .string(routineID)]
        if let webhookEnabled {
            var wh: [String: JSONValue] = ["enabled": .bool(webhookEnabled)]
            if rotateWebhookSecret { wh["rotateSecret"] = .bool(true) }
            if let webhookSecret, !webhookSecret.isEmpty { wh["secret"] = .string(webhookSecret) }
            input["webhook"] = .object(wh)
        } else if rotateWebhookSecret {
            input["webhook"] = .object(["enabled": .bool(true), "rotateSecret": .bool(true)])
        }
        if clearFileWatch {
            input["fileWatch"] = .null
        } else if let fileWatch {
            input["fileWatch"] = fileWatch.json
        }
        if clearGitEvent {
            input["gitEvent"] = .null
        } else if let gitEvent {
            input["gitEvent"] = gitEvent.json
        }
        if clearChannelDelivery {
            input["channelDelivery"] = .null
        } else if let channelDelivery {
            input["channelDelivery"] = channelDelivery.json
        }
        let result = try await call("routines.setTriggers", host: host, input: .object(input))
        guard let parsed = RemoteRoutineTriggers(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac updated triggers but sent back an unexpected reply.")
        }
        return parsed
    }

    /// Reads proactive `HEARTBEAT.md` schedule & content (`routines.getHeartbeat`). Nil on older Macs.
    func heartbeat(projectID: String? = nil, cwd: String? = nil, host: String) async throws -> RemoteHeartbeatConfig? {
        var input: [String: JSONValue] = [:]
        if let projectID, !projectID.isEmpty { input["projectId"] = .string(projectID) }
        if let cwd, !cwd.isEmpty { input["cwd"] = .string(cwd) }
        do {
            return RemoteHeartbeatConfig(json: try await call("routines.getHeartbeat", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Saves proactive `HEARTBEAT.md` configuration & markdown content (`routines.setHeartbeat`).
    func setHeartbeat(projectID: String? = nil, cwd: String? = nil,
                      enabled: Bool? = nil, intervalMs: Int? = nil,
                      activeHours: RemoteHeartbeatConfig.ActiveHours? = nil, clearActiveHours: Bool = false,
                      channelDelivery: RemoteRoutineChannelDelivery? = nil, clearChannelDelivery: Bool = false,
                      content: String? = nil, host: String) async throws -> RemoteHeartbeatConfig {
        var input: [String: JSONValue] = [:]
        if let projectID, !projectID.isEmpty { input["projectId"] = .string(projectID) }
        if let cwd, !cwd.isEmpty { input["cwd"] = .string(cwd) }
        if let enabled { input["enabled"] = .bool(enabled) }
        if let intervalMs { input["intervalMs"] = .number(Double(intervalMs)) }
        if clearActiveHours {
            input["activeHours"] = .null
        } else if let activeHours {
            input["activeHours"] = activeHours.json
        }
        if clearChannelDelivery {
            input["channelDelivery"] = .null
        } else if let channelDelivery {
            input["channelDelivery"] = channelDelivery.json
        }
        if let content { input["content"] = .string(content) }
        let result = try await call("routines.setHeartbeat", host: host, input: .object(input))
        guard let parsed = RemoteHeartbeatConfig(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac saved heartbeat settings but sent back an unexpected reply.")
        }
        return parsed
    }

    /// Triggers an immediate heartbeat check (`routines.runHeartbeatNow`).
    func runHeartbeatNow(projectID: String? = nil, cwd: String? = nil, host: String) async throws -> RemoteHeartbeatRunResult {
        var input: [String: JSONValue] = [:]
        if let projectID, !projectID.isEmpty { input["projectId"] = .string(projectID) }
        if let cwd, !cwd.isEmpty { input["cwd"] = .string(cwd) }
        return RemoteHeartbeatRunResult(json: try await call("routines.runHeartbeatNow", host: host, input: .object(input)))
    }

    /// Inspects workspace custom tools (`.aux/tools/`, `.opencode/tools/`, global) and trust state (`code.customTools`). Nil on older Macs.
    func customTools(sessionID: String? = nil, cwd: String? = nil, host: String) async throws -> RemoteCustomToolsResult? {
        var input: [String: JSONValue] = [:]
        if let sessionID, !sessionID.isEmpty { input["sessionId"] = .string(sessionID) }
        if let cwd, !cwd.isEmpty { input["cwd"] = .string(cwd) }
        do {
            return RemoteCustomToolsResult(json: try await call("code.customTools", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Persists workspace trust (or distrust) for custom tools (`code.setCustomToolsTrust`).
    func setCustomToolsTrust(sessionID: String? = nil, cwd: String? = nil, trusted: Bool, host: String) async throws -> RemoteCustomToolsTrustUpdate {
        var input: [String: JSONValue] = ["trusted": .bool(trusted)]
        if let sessionID, !sessionID.isEmpty { input["sessionId"] = .string(sessionID) }
        if let cwd, !cwd.isEmpty { input["cwd"] = .string(cwd) }
        return RemoteCustomToolsTrustUpdate(json: try await call("code.setCustomToolsTrust", host: host, input: .object(input)))
    }

    /// Inspects warm CLI processes and persistent OpenCode servers on the Mac (`models.providerCliPoolStatus`). Nil on older Macs.
    func providerCliPoolStatus(host: String) async throws -> RemoteCliPoolStatus? {
        do {
            return RemoteCliPoolStatus(json: try await call("models.providerCliPoolStatus", host: host, input: [:]))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Recycles one warm CLI process (by PID or provider) or all idle warm processes (`models.providerCliRecycleWarm`).
    func providerCliRecycleWarm(provider: String? = nil, pid: Int? = nil, all: Bool? = nil, host: String) async throws -> RemoteCliRecycleResult {
        var input: [String: JSONValue] = [:]
        if let provider, !provider.isEmpty { input["provider"] = .string(provider) }
        if let pid { input["pid"] = .number(Double(pid)) }
        if let all { input["all"] = .bool(all) }
        return RemoteCliRecycleResult(json: try await call("models.providerCliRecycleWarm", host: host, input: .object(input)))
    }
}
