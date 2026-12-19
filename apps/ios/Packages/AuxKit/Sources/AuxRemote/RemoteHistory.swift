import Foundation

/// One bounded window of a Mac transcript, ordered from oldest to newest as the Mac serves it.
public struct RemoteHistoryPage: Sendable, Equatable, Codable {
    public struct Turn: Sendable, Equatable, Codable {
        public let id: String
        public let ordinal: Int
        public let bodyVersion: Int?
        public let hasBody: Bool
        public let settled: Bool
        public let startedAt: Date?
        public internal(set) var summary: [RemoteMessage]
        public internal(set) var finalMessage: RemoteMessage?
        public let error: String?
    }

    public let revision: Int
    public let olderCursor: Int?
    public let turns: [Turn]
    /// nil when this Mac needs the older, separate sessions.messageRows query.
    public let messageRows: [RemoteMessageRow]?

    public func activeRows(in rows: [RemoteMessageRow]) -> [RemoteMessageRow] {
        guard let last = turns.last, !last.settled else { return [] }
        return rows.filter { $0.turnID == nil || $0.turnID == last.id }
    }

    public var activeTurnStartedAt: Date? {
        guard let turn = turns.last, !turn.settled else { return nil }
        return turn.startedAt
    }

    fileprivate init(revision: Int, olderCursor: Int?, turns: [Turn], messageRows: [RemoteMessageRow]?) {
        self.revision = revision
        self.olderCursor = olderCursor
        self.turns = turns
        self.messageRows = messageRows
    }

    public init(json: JSONValue) throws {
        guard let revision = json["transcriptRevision"]?.int, let turns = json["turns"]?.array else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent a chat history page Aux couldn’t read.")
        }
        self.revision = revision
        olderCursor = json["nextCursor"]?.int
        messageRows = json["messageRows"]?.array?.compactMap(RemoteMessageRow.init(json:))
        self.turns = try turns.map { row in
            guard let id = row["id"]?.string, !id.isEmpty, let ordinal = row["ordinal"]?.int else {
                throw RemoteError(code: "LEGACY_HISTORY", message: "This Mac chat has older transcript records.")
            }
            func messages(_ key: String) -> [RemoteMessage] {
                guard let value = row[key] else { return [] }
                return (value.array ?? [value]).compactMap(RemoteMessage.init(json:))
            }
            let summary = ["input", "steeringMessages", "activityMessages", "finalMessage", "trailingMessages", "imageResults"].flatMap(messages)
            let status = row["status"]?.string ?? ""
            return Turn(id: id, ordinal: ordinal, bodyVersion: row["bodyVersion"]?.int,
                        hasBody: row["hasBody"]?.bool ?? true, settled: status == "completed" || status == "interrupted",
                        startedAt: row["startedAt"]?.date, summary: summary,
                        finalMessage: messages("finalMessage").last(where: \.isAssistant), error: row["error"]?.text)
        }
    }
}

public extension RemoteControl {
    func historyPage(of session: String, host: String, olderThan: Int? = nil, limit: Int = 8) async throws -> RemoteHistoryPage {
        var input: [String: JSONValue] = ["sessionId": .string(session), "limit": .number(Double(limit)), "includeActivity": true, "includeRows": true]
        if let olderThan { input["cursor"] = .number(Double(olderThan)) }
        return try await RemoteHistoryPage(json: call("sessions.turns.list", host: host, input: .object(input)))
    }

    func activeMessages(of session: String, host: String) async throws -> [RemoteMessage] {
        let result = try await call("sessions.turns.activeMessages", host: host, input: ["sessionId": .string(session)])
        guard let messages = result.array else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an active turn Aux couldn’t read.")
        }
        return messages.compactMap(RemoteMessage.init(json:))
    }

    /// Reads just one chosen turn's tool activity, with the transcript revision it belongs to.
    func turnMessages(_ turn: RemoteHistoryPage.Turn, in session: String, host: String, revision: Int) async throws -> [RemoteMessage] {
        var cursor = 0
        var messages: [RemoteMessage] = []
        repeat {
            let input: JSONValue = ["sessionId": .string(session), "turnId": .string(turn.id), "revision": .number(Double(revision)),
                                    "cursor": .number(Double(cursor)), "limit": 100]
            let result = try await call("sessions.turns.messages", host: host, input: input)
            guard result["revision"]?.int == revision, let rows = result["messages"]?.array else {
                throw RemoteError(code: "HISTORY_CHANGED", message: "Your Mac changed the chat history. Reload it and try again.")
            }
            messages.append(contentsOf: rows.compactMap(RemoteMessage.init(json:)))
            guard let next = result["nextCursor"]?.int else { return messages }
            guard next > cursor else {
                throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an invalid chat history position.")
            }
            cursor = next
        } while !Task.isCancelled
        throw CancellationError()
    }
}

/// Bookkeeping for bounded, revisioned pages. A rewrite or a catch-up gap switches to the new page in one move.
public struct RemoteHistoryWindow: Sendable, Equatable {
    public private(set) var revision: Int?
    public private(set) var olderCursor: Int?
    public private(set) var turns: [RemoteHistoryPage.Turn] = []
    private var details: [String: [RemoteMessage]] = [:]

    public init() {}

    /// Persist the same window a normal open reads, even when only the final two turns were fetched.
    /// Message IDs already applied to earlier summaries survive as part of their messages.
    public func settledOpening(rows: [RemoteMessageRow]) -> RemoteHistoryPage? {
        guard let revision, turns.last?.settled == true else { return nil }
        let kept = Array(turns.suffix(8))
        return RemoteHistoryPage(revision: revision, olderCursor: kept.count < turns.count ? kept.first?.ordinal : olderCursor,
                                 turns: kept, messageRows: rows)
    }

    public mutating func refresh(_ page: RemoteHistoryPage) {
        let incoming = Self.deduplicated(page.turns)
        guard revision == page.revision, let first = incoming.first, turns.contains(where: { $0.id == first.id }) else {
            revision = page.revision
            olderCursor = page.olderCursor
            turns = incoming
            details = [:]
            return
        }
        let versions = Dictionary(turns.map { ($0.id, $0.bodyVersion) }, uniquingKeysWith: { _, latest in latest })
        for turn in incoming where (versions[turn.id] ?? nil) != turn.bodyVersion {
            details[turn.id] = nil
        }
        let incomingIDs = Set(incoming.map(\.id))
        turns.removeAll { $0.ordinal >= first.ordinal || incomingIDs.contains($0.id) }
        turns.append(contentsOf: incoming)
    }

    /// Whether `page` joins this window rather than replacing it: it reaches back to a turn the window holds, in the same
    /// transcript revision, or to the chat's first turn.
    public func continues(with page: RemoteHistoryPage) -> Bool {
        if page.olderCursor == nil { return true }
        guard revision == page.revision, let first = page.turns.first else { return false }
        return turns.contains { $0.id == first.id }
    }

    /// A page belongs to the exact load that requested it. A concurrent refresh or rewrite may replace that window.
    @discardableResult
    public mutating func prepend(_ page: RemoteHistoryPage, requested cursor: Int) -> Bool {
        guard revision == page.revision, olderCursor == cursor,
              page.turns.allSatisfy({ $0.ordinal < cursor }),
              (page.olderCursor ?? 0) < cursor else { return false }
        olderCursor = page.olderCursor
        let existingIDs = Set(turns.map(\.id))
        let incoming = Self.deduplicated(page.turns).filter { !existingIDs.contains($0.id) }
        turns.insert(contentsOf: incoming, at: 0)
        return true
    }

    private static func deduplicated(_ turns: [RemoteHistoryPage.Turn]) -> [RemoteHistoryPage.Turn] {
        var positions: [String: Int] = [:]
        var unique: [RemoteHistoryPage.Turn] = []
        unique.reserveCapacity(turns.count)
        for turn in turns {
            if let existing = positions[turn.id] {
                unique[existing] = turn
            } else {
                positions[turn.id] = unique.count
                unique.append(turn)
            }
        }
        return unique
    }

    /// Hydrates real Mac transcript row IDs from `sessions.messageRows` onto settled turns and expanded activity.
    public mutating func applyMessageRows(_ rows: [RemoteMessageRow]) {
        guard !rows.isEmpty else { return }
        let grouped = Dictionary(grouping: rows, by: \.turnID)
        var legacy = grouped[nil] ?? []
        for i in turns.indices {
            let scoped = grouped[turns[i].id]
            guard scoped != nil || !legacy.isEmpty else { continue }
            var remaining = scoped ?? legacy
            var turnRemaining = remaining
            turns[i].summary = RemoteMessageRow.attachIDs(to: turns[i].summary, consuming: &remaining)
            if scoped == nil { legacy = remaining }
            if let final = turns[i].finalMessage {
                if let matched = turns[i].summary.last(where: { $0.isAssistant && $0.timestamp == final.timestamp && $0.text == final.text && $0.id != nil }) {
                    turns[i].finalMessage = matched
                } else {
                    turns[i].finalMessage = RemoteMessageRow.attachIDs(to: [final], consuming: &turnRemaining).first
                }
            }
            if let expanded = details[turns[i].id] {
                details[turns[i].id] = RemoteMessageRow.attachIDs(to: expanded, from: scoped ?? rows)
            }
        }
    }

    @discardableResult
    public mutating func expand(_ turn: RemoteHistoryPage.Turn, revision: Int, messages: [RemoteMessage]) -> Bool {
        guard self.revision == revision, turns.contains(turn) else { return false }
        details[turn.id] = messages
        return true
    }

    public func expanded(_ id: String) -> Bool { details[id] != nil }

    public func messages(of turn: RemoteHistoryPage.Turn) -> [RemoteMessage] {
        guard let full = details[turn.id], !full.isEmpty else { return turn.summary }
        return full
    }

    public func items(of turn: RemoteHistoryPage.Turn) -> [RemoteChatItem] {
        var transcript = RemoteTranscript(messages: messages(of: turn))
        if let error = turn.error { transcript.fail(error) }
        var items = transcript.items(finalAnswer: turn.finalMessage)
        // The Mac may project image receipts into a turn summary separately from its raw activity.
        if expanded(turn.id), let reply = items.lastIndex(where: { $0.role == .reply }) {
            items[reply].appendImages(turn.summary.flatMap(\.generatedImages))
        }
        return items
    }
}
