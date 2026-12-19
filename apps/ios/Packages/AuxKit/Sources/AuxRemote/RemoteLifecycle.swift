import Foundation

/// Wake condition for a snoozed thread (`sessions.snooze`).
public enum RemoteSnoozeWakeTrigger: String, Sendable, Codable, CaseIterable, Hashable, Identifiable {
    case timer, error, approval, pr

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .timer: "When timer ends"
        case .error: "On error"
        case .approval: "When approval is needed"
        case .pr: "On pull request update"
        }
    }
}

/// Server-owned lifecycle state for one thread (`sessions.lifecycle`).
public struct RemoteThreadLifecycle: Sendable, Equatable, Hashable {
    public var settledAt: Date?
    public var snoozedUntil: Date?
    public var snoozeWakeOn: [RemoteSnoozeWakeTrigger]
    public var groupID: String?
    public var groupName: String?
    public var needsYouDismissedAt: Date?

    public init(settledAt: Date? = nil, snoozedUntil: Date? = nil, snoozeWakeOn: [RemoteSnoozeWakeTrigger] = [],
                groupID: String? = nil, groupName: String? = nil, needsYouDismissedAt: Date? = nil) {
        self.settledAt = settledAt
        self.snoozedUntil = snoozedUntil
        self.snoozeWakeOn = snoozeWakeOn
        self.groupID = groupID
        self.groupName = groupName
        self.needsYouDismissedAt = needsYouDismissedAt
    }

    public init(json: JSONValue) {
        self.init(
            settledAt: json["settledAt"]?.date,
            snoozedUntil: json["snoozedUntil"]?.date,
            snoozeWakeOn: (json["snoozeWakeOn"]?.array ?? []).compactMap { $0.string.flatMap(RemoteSnoozeWakeTrigger.init(rawValue:)) },
            groupID: json["groupId"]?.text,
            groupName: json["groupName"]?.text,
            needsYouDismissedAt: json["needsYouDismissedAt"]?.date
        )
    }

    public var isSettled: Bool { settledAt != nil }
    public var isSnoozed: Bool { snoozedUntil.map { $0 > .now } ?? false }
}

/// An optional thread group organizing related chats (`sessions.lifecycle` / `sessions.setGroup`).
public struct RemoteThreadGroup: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var createdAt: Date?

    public init(id: String, name: String, createdAt: Date? = nil) {
        self.id = id
        self.name = name
        self.createdAt = createdAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, let name = json["name"]?.text else { return nil }
        self.init(id: id, name: name, createdAt: json["createdAt"]?.date)
    }
}

/// One thread waiting in the Needs You triage queue (`sessions.needsYou` / `sessions.lifecycle`).
public struct RemoteNeedsYouItem: Sendable, Equatable, Hashable, Identifiable {
    public enum Reason: String, Sendable, Equatable, Hashable {
        case approval
        case secret
        case answer
        case error
        case prReady = "pr-ready"

        public var badge: String {
            switch self {
            case .approval: "Approval"
            case .secret: "Secret"
            case .answer: "Answer"
            case .error: "Error"
            case .prReady: "PR Review"
            }
        }
    }

    public var sessionID: String
    public var title: String
    public var projectID: String?
    public var reason: Reason
    public var detail: String?
    public var updatedAt: Date?
    public var groupID: String?
    public var groupName: String?
    public var pr: RemoteStackLayer.PRSummary?

    public var id: String { sessionID }

    public init(sessionID: String, title: String, projectID: String? = nil, reason: Reason, detail: String? = nil,
                updatedAt: Date? = nil, groupID: String? = nil, groupName: String? = nil, pr: RemoteStackLayer.PRSummary? = nil) {
        self.sessionID = sessionID
        self.title = title
        self.projectID = projectID
        self.reason = reason
        self.detail = detail
        self.updatedAt = updatedAt
        self.groupID = groupID
        self.groupName = groupName
        self.pr = pr
    }

    /// Older inbox snapshots may also list finished replies. They are activity, never approvals.
    static func isCompletion(_ reason: String?) -> Bool {
        reason == "done" || reason == "completed"
    }

    public init?(json: JSONValue) {
        guard let sessionID = json["sessionId"]?.text, !Self.isCompletion(json["reason"]?.string) else { return nil }
        let reason = json["reason"]?.string.flatMap(Reason.init(rawValue:)) ?? .approval
        self.init(
            sessionID: sessionID,
            title: json["title"]?.text ?? "Chat",
            projectID: json["projectId"]?.text,
            reason: reason,
            detail: json["detail"]?.text,
            updatedAt: json["updatedAt"]?.date,
            groupID: json["groupId"]?.text,
            groupName: json["groupName"]?.text,
            pr: RemoteStackLayer.PRSummary(json: json["pr"])
        )
    }
}

/// Combined lifecycle snapshot returned by `sessions.lifecycle`.
public struct RemoteLifecycleSnapshot: Sendable, Equatable {
    public var threads: [String: RemoteThreadLifecycle]
    public var groups: [RemoteThreadGroup]
    public var needsYou: [RemoteNeedsYouItem]
    public var needsYouCount: Int

    public init(threads: [String: RemoteThreadLifecycle] = [:], groups: [RemoteThreadGroup] = [],
                needsYou: [RemoteNeedsYouItem] = [], needsYouCount: Int? = nil) {
        self.threads = threads
        self.groups = groups
        self.needsYou = needsYou
        self.needsYouCount = needsYouCount ?? needsYou.count
    }

    public init(json: JSONValue) {
        let rawThreads = json["threads"]?.object ?? [:]
        var threads: [String: RemoteThreadLifecycle] = [:]
        for (id, value) in rawThreads {
            threads[id] = RemoteThreadLifecycle(json: value)
        }
        let groups = (json["groups"]?.array ?? []).compactMap(RemoteThreadGroup.init(json:))
        let entries = json["needsYou"]?.array ?? []
        let needsYou = entries.compactMap(RemoteNeedsYouItem.init(json:))
        let completed = entries.filter { RemoteNeedsYouItem.isCompletion($0["reason"]?.string) }.count
        let reported = json["needsYouCount"]?.int ?? entries.count
        self.init(threads: threads, groups: groups, needsYou: needsYou, needsYouCount: max(needsYou.count, max(0, reported) - completed))
    }
}

/// Result of `sessions.settle`, including any repo lifecycle cleanup triggered by `aux.json`.
public struct RemoteSettleResult: Sendable, Equatable {
    public var sessionID: String
    public var settledAt: Date?
    public var stoppedServers: Bool
    public var hooksRun: Int
    public var removedWorktree: String?

    public init(json: JSONValue, fallbackSessionID: String) {
        sessionID = json["sessionId"]?.text ?? fallbackSessionID
        settledAt = json["settledAt"]?.date
        stoppedServers = json["cleanup"]?["stoppedServers"]?.bool ?? false
        hooksRun = json["cleanup"]?["hooksRun"]?.int ?? 0
        removedWorktree = json["cleanup"]?["removedWorktree"]?.text
    }
}

/// Result of `sessions.snooze`.
public struct RemoteSnoozeResult: Sendable, Equatable {
    public var sessionID: String
    public var snoozedUntil: Date?
    public var wakeOn: [RemoteSnoozeWakeTrigger]

    public init(json: JSONValue, fallbackSessionID: String) {
        sessionID = json["sessionId"]?.text ?? fallbackSessionID
        snoozedUntil = json["snoozedUntil"]?.date
        wakeOn = (json["snoozeWakeOn"]?.array ?? []).compactMap { $0.string.flatMap(RemoteSnoozeWakeTrigger.init(rawValue:)) }
    }
}

/// Result of `sessions.setGroup`.
public struct RemoteGroupResult: Sendable, Equatable {
    public var groupID: String?
    public var groupName: String?
    public var sessionIDs: [String]

    public init(json: JSONValue) {
        groupID = json["groupId"]?.text
        groupName = json["groupName"]?.text
        sessionIDs = (json["sessionIds"]?.array ?? []).compactMap(\.text)
    }
}

public extension RemoteControl {
    /// Reads server-owned thread lifecycle, groups, and Needs You queue (`sessions.lifecycle`). Returns nil on older Macs.
    func lifecycle(host: String, sessionID: String? = nil) async throws -> RemoteLifecycleSnapshot? {
        var input: [String: JSONValue] = [:]
        if let sessionID { input["sessionId"] = .string(sessionID) }
        do {
            return RemoteLifecycleSnapshot(json: try await call("sessions.lifecycle", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Reads the Needs You triage queue (`sessions.needsYou`). Returns empty on older Macs.
    func needsYouQueue(host: String, excludeSessionID: String? = nil) async throws -> [RemoteNeedsYouItem] {
        var input: [String: JSONValue] = [:]
        if let excludeSessionID { input["excludeSessionId"] = .string(excludeSessionID) }
        do {
            let result = try await call("sessions.needsYou", host: host, input: .object(input))
            return (result["items"]?.array ?? []).compactMap(RemoteNeedsYouItem.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Marks a thread settled or active (`sessions.settle`). Runs `aux.json` `stopOnSettle`/`runOnSettle` on the Mac.
    @discardableResult
    func settleSession(_ sessionID: String, settled: Bool, host: String) async throws -> RemoteSettleResult {
        let result = try await call("sessions.settle", host: host, input: [
            "sessionId": .string(sessionID), "settled": .bool(settled),
        ])
        return RemoteSettleResult(json: result, fallbackSessionID: sessionID)
    }

    /// Snoozes a thread until `until` (or unsnoozes when `until == nil`) with optional wake triggers (`sessions.snooze`).
    @discardableResult
    func snoozeSession(_ sessionID: String, until: Date?, wakeOn: [RemoteSnoozeWakeTrigger] = [.timer, .error, .approval],
                       host: String) async throws -> RemoteSnoozeResult {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var input: [String: JSONValue] = [
            "sessionId": .string(sessionID),
            "until": until.map { .string(iso.string(from: $0)) } ?? .null,
        ]
        if until != nil {
            input["wakeOn"] = .array(wakeOn.map { .string($0.rawValue) })
        }
        let result = try await call("sessions.snooze", host: host, input: .object(input))
        return RemoteSnoozeResult(json: result, fallbackSessionID: sessionID)
    }

    /// Dismisses a thread from the Needs You queue until a new event arrives (`sessions.dismissNeedsYou`).
    func dismissNeedsYou(_ sessionID: String, host: String) async throws {
        _ = try await call("sessions.dismissNeedsYou", host: host, input: ["sessionId": .string(sessionID)])
    }

    /// Assigns a thread to a group, creates a new group by name, or removes it from its group (`sessions.setGroup`).
    @discardableResult
    func setSessionGroup(_ sessionID: String, groupID: String?, groupName: String? = nil, targetSessionID: String? = nil,
                         host: String) async throws -> RemoteGroupResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(sessionID),
            "groupId": groupID.map(JSONValue.string) ?? .null,
        ]
        if let groupName { input["groupName"] = .string(groupName) }
        if let targetSessionID { input["targetSessionId"] = .string(targetSessionID) }
        return RemoteGroupResult(json: try await call("sessions.setGroup", host: host, input: .object(input)))
    }
}
