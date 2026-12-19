import Foundation
import CryptoKit

/// A browser session on the Mac the phone can run code in (`cli.repl*`).
public struct RemoteRepl: Sendable, Equatable {
    public var id: String
    public var idempotentRuns: Bool
}

public struct RemoteReplResult: Sendable, Equatable {
    public var text: String
    public var imageCount: Int
    public var error: String?
    public var elapsedMs: Int
}

/// One terminal slot of a Mac chat (`code.terminalSlots`). The default shell has `slot == nil` and `number == 1`.
public struct RemoteTerminalSlot: Sendable, Equatable, Hashable, Identifiable {
    public var slot: String?
    public var number: Int
    public var cwd: String?
    public var running: Bool
    public var command: String?

    public var id: String { slot ?? "primary" }
    public var title: String { command.map { "\($0)" } ?? "Shell \(number)" }

    public init(slot: String? = nil, number: Int = 1, cwd: String? = nil, running: Bool = false, command: String? = nil) {
        self.slot = slot
        self.number = number
        self.cwd = cwd
        self.running = running
        self.command = command
    }

    public init?(json: JSONValue) {
        guard let number = json["number"]?.int else { return nil }
        self.init(
            slot: json["slot"]?.text,
            number: number,
            cwd: json["cwd"]?.text,
            running: json["running"]?.bool ?? false,
            command: json["command"]?["label"]?.text
        )
    }

    public static let primary = RemoteTerminalSlot(slot: nil, number: 1)
}

/// One read of a Mac chat's terminal (`code.terminalRead`).
public struct RemoteTerminalRead: Sendable, Equatable {
    /// Whether the chat has a terminal at all.
    public var open: Bool
    /// The shell's number: a new one means the shell started again and `reset` is set.
    public var terminal: Int?
    /// Canonical PTY generation token (accepts either string or numeric `terminal` from the Mac).
    public var terminalToken: String?
    public var running: Bool
    public var exitCode: Int?
    /// Raw terminal output, escape sequences and all.
    public var data: String
    /// Where the next read starts.
    public var offset: Int
    /// `data` is everything kept: draw it on a cleared screen.
    public var reset: Bool
    /// The program in front, as the shell marked it.
    public var command: String?
    /// Highest contiguous `seq` written to this PTY generation for the caller's `writerId` (nil on older Macs).
    public var ackSeq: Int?

    public init(json: JSONValue) {
        open = json["open"]?.bool ?? false
        terminal = json["terminal"]?.int
        terminalToken = json["terminal"]?.text ?? json["terminal"]?.int.map(String.init)
        running = json["running"]?.bool ?? false
        exitCode = json["exitCode"]?.int
        data = json["data"]?.string ?? ""
        offset = json["offset"]?.int ?? 0
        reset = json["reset"]?.bool ?? false
        command = json["command"]?["label"]?.string
        ackSeq = json["ackSeq"]?.int
    }
}

/// Reply from `code.terminalWrite`, carrying optional per-writer deduplication acknowledgement.
public struct RemoteTerminalWriteResult: Sendable, Equatable {
    public var ackSeq: Int?
    public var terminal: String?
    public var duplicate: Bool

    public init(ackSeq: Int? = nil, terminal: String? = nil, duplicate: Bool = false) {
        self.ackSeq = ackSeq
        self.terminal = terminal
        self.duplicate = duplicate
    }

    public init(json: JSONValue) {
        ackSeq = json["ackSeq"]?.int
        terminal = json["terminal"]?.text ?? json["terminal"]?.int.map(String.init)
        duplicate = json["duplicate"]?.bool ?? false
    }
}

/// The staged rewind boundary returned by `chats.rewind`, `chats.undoRewind`, and `chats.rewindState`.
public struct RemoteRewindBoundary: Sendable, Equatable, Codable {
    public let messageID: String
    public let turnID: String
    public let stagedAt: Date?

    public init(messageID: String, turnID: String, stagedAt: Date? = nil) {
        self.messageID = messageID
        self.turnID = turnID
        self.stagedAt = stagedAt
    }

    init?(json: JSONValue?) {
        guard let json, let messageID = json["messageId"]?.text, let turnID = json["turnId"]?.text else { return nil }
        self.init(messageID: messageID, turnID: turnID, stagedAt: json["stagedAt"]?.date)
    }
}

/// The result of `chats.rewind`: the staged boundary and the rewound user message's draft text for the composer.
public struct RemoteRewindResult: Sendable, Equatable {
    public let rewind: RemoteRewindBoundary?
    public let draft: String?

    public init(rewind: RemoteRewindBoundary?, draft: String?) {
        self.rewind = rewind
        self.draft = draft
    }

    init(json: JSONValue) {
        rewind = RemoteRewindBoundary(json: json["rewind"])
        draft = Self.draftText(from: json["draft"])
    }

    static func draftText(from value: JSONValue?) -> String? {
        guard let value, !value.isNull else { return nil }
        if let text = value.string { return text }
        if let parts = value.array {
            let texts = parts.compactMap { part -> String? in
                if let text = part.string { return text }
                return part["type"]?.string == "text" ? part["text"]?.string : nil
            }
            return texts.isEmpty ? nil : texts.joined(separator: "\n")
        }
        return nil
    }
}

/// The result of `chats.fork`: the newly forked session and, when forking from a user message, its draft text.
public struct RemoteForkResult: Sendable, Equatable {
    public let session: RemoteSession
    public let draft: String?

    public init(session: RemoteSession, draft: String? = nil) {
        self.session = session
        self.draft = draft
    }
}

/// The Mac's standing agent instructions (`AGENTS.md`), preserving any leading heading and HTML
/// comment preamble exactly as desktop Settings › Agent does (`settings/pages/agent.ts`).
public struct RemoteAgentInstructions: Sendable, Equatable {
    public static let defaultPreamble = "# Agent Rules\n\n"

    public var preamble: String
    public var body: String

    public init(preamble: String = Self.defaultPreamble, body: String = "") {
        self.preamble = preamble
        self.body = body
    }

    public static func parse(_ content: String) -> Self {
        let normalized = content.replacingOccurrences(of: "\r\n", with: "\n")
        var cursor = normalized.startIndex
        let end = normalized.endIndex

        func skipWhitespace(_ from: String.Index) -> String.Index {
            var index = from
            while index < end, normalized[index].isWhitespace { index = normalized.index(after: index) }
            return index
        }

        while true {
            let start = skipWhitespace(cursor)
            guard start < end else { break }
            if normalized[start] == "#" {
                guard let newline = normalized[start..<end].firstIndex(of: "\n") else { break }
                cursor = normalized.index(after: newline)
                continue
            }
            if normalized[start..<end].hasPrefix("<!--") {
                let afterOpen = normalized.index(start, offsetBy: 4)
                guard let closeRange = normalized[afterOpen..<end].range(of: "-->") else { break }
                var after = closeRange.upperBound
                while after < end, normalized[after].isWhitespace, normalized[after] != "\n" {
                    after = normalized.index(after: after)
                }
                if after < end, normalized[after] == "\n" {
                    after = normalized.index(after: after)
                }
                cursor = after
                continue
            }
            break
        }
        cursor = skipWhitespace(cursor)
        let head = String(normalized[..<cursor])
        let trimmedHead = head.trimmingCharacters(in: .whitespacesAndNewlines)
        let preamble = trimmedHead.isEmpty ? defaultPreamble : trimTrailingWhitespace(head) + "\n\n"
        let body = trimTrailingWhitespace(String(normalized[cursor...]))
        return Self(preamble: preamble, body: body)
    }

    public func formatted(text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? preamble : "\(preamble)\(trimmed)\n"
    }

    private static func trimTrailingWhitespace(_ value: String) -> String {
        var end = value.endIndex
        while end > value.startIndex {
            let previous = value.index(before: end)
            guard value[previous].isWhitespace else { break }
            end = previous
        }
        return String(value[..<end])
    }
}

/// Typed wrappers for the allowlisted procedures.
public extension RemoteControl {
    enum Archived: String, Sendable { case exclude, include, only }

    /// The Mac uses the same account-scoped chat ID for every retry of this request.
    static func sessionID(for requestID: String) -> String {
        let digest = Data(SHA256.hash(data: Data(requestID.utf8)))
        let encoded = digest.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        return "r_" + encoded.prefix(19)
    }

    /// The chat list the desktop sidebar shows: newest first, pinned first, root chats only. A message sent to several
    /// models stays one row per model, each marked as compared (`RemoteSession.compare`): the desktop's one-row-per-group
    /// form (`compare: "lead"`) opens a compare page the phone doesn't have and would hide every chat but the first.
    func sessions(host: String, archived: Archived = .exclude, projectIDs: [String]? = nil, query: String? = nil, limit: Int = 100, cursor: Int? = nil) async throws -> [RemoteSession] {
        try await sessionListing(host: host, archived: archived, projectIDs: projectIDs, query: query, limit: limit, cursor: cursor).rows
    }

    func sessionListing(host: String, archived: Archived = .exclude, projectIDs: [String]? = nil, query: String? = nil, limit: Int = 100, cursor: Int? = nil) async throws -> (rows: [RemoteSession], sealed: Bool) {
        var input: [String: JSONValue] = ["archived": .string(archived.rawValue), "limit": .number(Double(min(limit, 200)))]
        if let cursor, cursor > 0 { input["cursor"] = .number(Double(cursor)) }
        let query = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let procedure: String
        if projectIDs == nil, query.isEmpty {
            // An older Mac ignores the projection and still returns lightweight session rows.
            procedure = "sessions.list"
            input["projection"] = "preview"
        } else {
            procedure = "sessions.listPreviewItems"
            input["compact"] = true
            if let projectIDs { input["projectIds"] = .array(projectIDs.map(JSONValue.string)) }
            if !query.isEmpty { input["q"] = .string(query) }
        }
        let (result, sealed) = try await routedRead(procedure, host: host, input: .object(input))
        return ((result.array ?? result["items"]?.array ?? []).compactMap(RemoteSession.init(json:)), sealed)
    }

    /// Every chat the list would show, read a page of 200 at a time (the Mac's `cursor` is an offset) until a page
    /// comes back short.
    func allSessions(host: String, archived: Archived = .exclude, projectIDs: [String]? = nil, query: String? = nil) async throws -> [RemoteSession] {
        var all: [RemoteSession] = []
        while true {
            let page = try await sessions(host: host, archived: archived, projectIDs: projectIDs, query: query, limit: 200, cursor: all.count)
            all += page
            if page.count < 200 { return all }
            try Task.checkCancellation()
        }
    }

    /// Chat IDs matching message text, newest/best first (`chats.search`). Hydrate them with `previews(of:host:)`.
    func searchChats(host: String, query: String, limit: Int = 40) async throws -> [String] {
        let result = try await call("chats.search", host: host, input: ["q": .string(query), "limit": .number(Double(limit)), "archived": "exclude"])
        return (result["chats"]?.array ?? []).compactMap { $0["sessionId"]?.text }
    }

    /// The latest state of some chats by ID, such as a chat's sub-agents: status, model and what each said last.
    func previews(of ids: [String], host: String) async throws -> [RemoteSession] {
        guard !ids.isEmpty else { return [] }
        // Sub-agents are child chats, which the list leaves out unless asked for every parent (sessions.mjs `parent`).
        let input: JSONValue = ["sessionIds": .array(ids.map(JSONValue.string)), "parent": "all", "archived": "include", "compact": true,
                                "limit": .number(Double(min(ids.count, 200)))]
        let result = try await call("sessions.listPreviewItems", host: host, input: input)
        return (result.array ?? result["items"]?.array ?? []).compactMap(RemoteSession.init(json:))
    }

    func session(_ id: String, host: String) async throws -> RemoteSession {
        let result = try await call("sessions.get", host: host, input: ["sessionId": .string(id)])
        guard let session = RemoteSession(json: result) else { throw RemoteError(code: "NOT_FOUND", message: "That chat isn't on your Mac anymore.") }
        return session
    }

    func messages(of session: String, host: String) async throws -> [RemoteMessage] {
        let result = try await call("sessions.messages", host: host, input: ["sessionId": .string(session)])
        return (result.array ?? result["messages"]?.array ?? []).compactMap(RemoteMessage.init(json:))
    }

    /// Durable transcript rows with the Mac's real row IDs needed by `chats.fork` and `chats.rewind`.
    func messageRows(of session: String, turnIDs: [String]? = nil, host: String) async throws -> [RemoteMessageRow] {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let turnIDs {
            guard !turnIDs.isEmpty else { return [] }
            input["turnIds"] = .array(turnIDs.map(JSONValue.string))
        }
        let result = try await call("sessions.messageRows", host: host, input: .object(input))
        return (result.array ?? result["rows"]?.array ?? []).compactMap(RemoteMessageRow.init(json:))
    }

    /// Starts a chat on the Mac and sends its first message. A stable request ID lets the Mac return
    /// the same chat when a relay timeout causes the phone to resend the request.
    func createAndPrompt(host: String, requestID: String = UUID().uuidString, text: String, projectID: String? = nil, model: RemoteModelSelection? = nil,
                         permissionMode: RemotePermissionMode? = nil, planMode: Bool = false, title: String? = nil,
                         at date: Date = .now, features knownFeatures: Set<RemoteFeature>? = nil) async throws -> RemoteSession {
        let id = Self.sessionID(for: requestID)
        let capabilities = if let knownFeatures { knownFeatures } else { try await features(host: host) }
        guard !planMode || capabilities.contains(.planMode) else {
            throw RemoteError(code: "PLAN_MODE_UNSUPPORTED", message: "Update Aux on your Mac to start this chat in Plan Mode, or turn it off in Access.")
        }
        let supportsRequestID = capabilities.contains(.taskStartRequestID)
        var input: [String: JSONValue] = [
            "id": .string(id),
            "message": ["role": "user", "content": .string(text), "timestamp": .number((date.timeIntervalSince1970 * 1000).rounded())],
            "incognito": false,
            "ephemeral": false,
        ]
        if supportsRequestID { input["requestId"] = .string(requestID) }
        if let projectID { input["projectId"] = .string(projectID) }
        if let title { input["title"] = .string(title) }
        if let model {
            input["model"] = try JSONValue(encoding: model)
            input["runtimeConfig"] = ["strictModelSelection": true]
        }
        if let permissionMode { input["permissionMode"] = .string(permissionMode.rawValue) }
        if planMode { input["planMode"] = true }
        let result: JSONValue
        do {
            result = try await call("sessions.createAndPrompt", host: host, input: .object(input))
        } catch let error as RemoteError where !supportsRequestID && error.code == "CONFLICT" {
            return try await session(id, host: host)
        }
        guard let session = RemoteSession(json: result), session.id == id else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac started the chat but sent back something unexpected.")
        }
        return session
    }

    /// Starts a chat on the Mac with nothing in it yet, for a first message whose files have to be in the chat's folder
    /// before it's sent. The phone names the chat, so one whose answer was lost is found again instead of made twice.
    func create(host: String, id: String = RemoteControl.sessionID(for: UUID().uuidString), projectID: String? = nil,
                model: RemoteModelSelection? = nil, permissionMode: RemotePermissionMode? = nil) async throws -> RemoteSession {
        var input: [String: JSONValue] = ["id": .string(id), "incognito": false, "ephemeral": false]
        if let projectID { input["projectId"] = .string(projectID) }
        if let model {
            input["model"] = try JSONValue(encoding: model)
            input["runtimeConfig"] = ["strictModelSelection": true]
        }
        if let permissionMode { input["permissionMode"] = .string(permissionMode.rawValue) }
        let result: JSONValue
        do {
            result = try await call("sessions.create", host: host, input: .object(input))
        } catch let error as RemoteError where error.mayHaveRun || error.code == "CONFLICT" {
            guard let made = try? await session(id, host: host) else { throw error }
            return made
        }
        guard let session = RemoteSession(json: result) else { throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac started the chat but sent back something unexpected.") }
        return session
    }

    func update(_ session: String, host: String, title: String? = nil, pinned: Bool? = nil, model: RemoteModelSelection? = nil,
                permissionMode: RemotePermissionMode? = nil, historyTransferFrom: String? = nil,
                serviceTier: String?? = nil, mcpOff: [String]?? = nil) async throws {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let title { input["title"] = .string(title) }
        if let pinned { input["pinned"] = .bool(pinned) }
        if let model {
            input["model"] = try JSONValue(encoding: model)
            if let historyTransferFrom { input["historyTransferFrom"] = .string(historyTransferFrom) }
        }
        if let permissionMode { input["permissionMode"] = .string(permissionMode.rawValue) }
        var runtimeConfig: [String: JSONValue] = [:]
        if let serviceTier {
            runtimeConfig["serviceTier"] = serviceTier.map(JSONValue.string) ?? .null
        }
        if let mcpOff {
            runtimeConfig["mcpOff"] = mcpOff.map { .array($0.map(JSONValue.string)) } ?? .null
        }
        if !runtimeConfig.isEmpty { input["runtimeConfig"] = .object(runtimeConfig) }
        _ = try await call("sessions.update", host: host, input: .object(input))
    }

    func archive(_ session: String, host: String) async throws { _ = try await call("sessions.archive", host: host, input: ["sessionId": .string(session)]) }
    func unarchive(_ session: String, host: String) async throws { _ = try await call("sessions.unarchive", host: host, input: ["sessionId": .string(session)]) }
    func deleteSession(_ session: String, host: String) async throws { _ = try await call("sessions.delete", host: host, input: ["sessionId": .string(session)]) }
    func markRead(_ session: String, host: String) async throws { _ = try await call("sessions.markRead", host: host, input: ["sessionId": .string(session)]) }
    func markUnread(_ session: String, host: String) async throws { _ = try await call("sessions.markUnread", host: host, input: ["sessionId": .string(session)]) }
    /// Stops the run where it is.
    func abort(_ session: String, host: String) async throws { _ = try await call("sessions.abort", host: host, input: ["sessionId": .string(session)]) }
    /// Stops the run and drops its open question, as the question card's Cancel does.
    func interrupt(_ session: String, host: String) async throws { _ = try await call("sessions.interrupt", host: host, input: ["sessionId": .string(session)]) }

    /// Stages a rewind of a Mac chat to an earlier user message (`chats.rewind` returns `{rewind, draft}`).
    @discardableResult
    func rewind(_ session: String, toMessageID: String, host: String) async throws -> RemoteRewindResult {
        let result = try await call("chats.rewind", host: host, input: ["sessionId": .string(session), "messageId": .string(toMessageID)])
        return RemoteRewindResult(json: result)
    }

    /// Undoes the currently staged rewind on a Mac chat (`chats.undoRewind` returns `{rewind}`).
    @discardableResult
    func undoRewind(_ session: String, host: String) async throws -> RemoteRewindBoundary? {
        let result = try await call("chats.undoRewind", host: host, input: ["sessionId": .string(session)])
        return RemoteRewindBoundary(json: result["rewind"])
    }

    /// Reads the currently staged rewind boundary of a Mac chat (`chats.rewindState` returns `{rewind}`).
    func rewindState(_ session: String, host: String) async throws -> RemoteRewindBoundary? {
        let result = try await call("chats.rewindState", host: host, input: ["sessionId": .string(session)])
        return RemoteRewindBoundary(json: result["rewind"])
    }

    /// Forks a Mac chat from a real transcript row ID into a new chat on the Mac (`chats.fork` returns `{session, draft}`).
    func fork(_ session: String, fromMessageID: String, host: String) async throws -> RemoteSession {
        try await forkChat(session, fromMessageID: fromMessageID, host: host).session
    }

    /// Forks a Mac chat from a real transcript row ID, returning both the new chat and any user draft text.
    func forkChat(_ session: String, fromMessageID: String, host: String) async throws -> RemoteForkResult {
        let result = try await call("chats.fork", host: host, input: ["sessionId": .string(session), "messageId": .string(fromMessageID)])
        let sessionValue = result["session"] ?? result
        guard let forked = RemoteSession(json: sessionValue) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac forked the chat but sent back something unexpected.")
        }
        return RemoteForkResult(session: forked, draft: RemoteRewindResult.draftText(from: result["draft"]))
    }

    /// Takes a held message out of the chat's queue on the Mac; returns the chat as it now stands.
    @discardableResult
    func removeQueuedMessage(_ message: RemoteHeldMessage, in session: String, host: String) async throws -> RemoteSession? {
        RemoteSession(json: try await call("sessions.removeQueuedMessage", host: host, input: ["sessionId": .string(session), "message": message.json]))
    }

    /// Rewrites a held message before it's sent. CONFLICT when it has already gone.
    @discardableResult
    func updateQueuedMessage(_ message: RemoteHeldMessage, text: String, in session: String, host: String) async throws -> RemoteSession? {
        RemoteSession(json: try await call("sessions.updateQueuedMessage", host: host,
                                           input: ["sessionId": .string(session), "message": message.json, "text": .string(text)]))
    }

    /// Moves a held message to sit before another, or to the end with none.
    @discardableResult
    func moveQueuedMessage(_ message: RemoteHeldMessage, before next: RemoteHeldMessage?, in session: String, host: String) async throws -> RemoteSession? {
        RemoteSession(json: try await call("sessions.moveQueuedMessage", host: host, input: [
            "sessionId": .string(session), "message": message.json, "beforeTimestamp": next.map { .number($0.timestamp) } ?? .null,
        ]))
    }

    /// Replaces a sent message and runs the chat again from it; what came after it is gone (`sessions.editUserMessage`).
    @discardableResult
    func editUserMessage(_ messageID: String, content: String, in session: String, host: String) async throws -> RemoteSession? {
        let result = try await call("sessions.editUserMessage", host: host,
                                    input: ["sessionId": .string(session), "messageId": .string(messageID), "content": .string(content)])
        return RemoteSession(json: result["session"] ?? result)
    }

    /// Sends one first message to several models at once, a chat each, grouped as a compare (`sessions.compare`).
    func compare(host: String, requestID: UUID = UUID(), text: String, models: [RemoteModelSelection], projectID: String? = nil,
                 permissionMode: RemotePermissionMode? = nil, planMode: Bool = false, at date: Date = .now) async throws -> RemoteCompareStart {
        var input: [String: JSONValue] = [
            "message": ["role": "user", "content": .string(text), "timestamp": .number((date.timeIntervalSince1970 * 1000).rounded())],
            "models": .array(try models.map { try JSONValue(encoding: $0) }),
            "requestId": .string(requestID.uuidString.lowercased()),
            "incognito": false,
            "ephemeral": false,
        ]
        if let projectID { input["projectId"] = .string(projectID) }
        if let permissionMode { input["permissionMode"] = .string(permissionMode.rawValue) }
        if planMode { input["planMode"] = true }
        let result = try await call("sessions.compare", host: host, input: .object(input))
        guard let start = RemoteCompareStart(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac started the compare but sent back something unexpected.")
        }
        return start
    }

    /// Lists the chat's default shell and any additional terminal slots (`code.terminalSlots`).
    /// Falls back cleanly to the primary slot on older Macs without multi-slot support.
    func terminalSlots(_ session: String, host: String) async throws -> [RemoteTerminalSlot] {
        do {
            let result = try await call("code.terminalSlots", host: host, input: ["sessionId": .string(session)])
            let slots = (result["terminals"]?.array ?? []).compactMap(RemoteTerminalSlot.init(json:))
            return slots.isEmpty ? [.primary] : slots
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return [.primary]
        }
    }

    /// Starts the Mac chat's terminal, or joins the one running: the login shell in the chat's folder, at this size.
    /// → the shell's number, which changes when it starts again.
    func terminalOpen(_ session: String, cols: Int, rows: Int, slot: String? = nil, create: Bool = false, host: String) async throws -> Int? {
        var input: [String: JSONValue] = ["sessionId": .string(session), "cols": .number(Double(cols)), "rows": .number(Double(rows))]
        if let slot { input["slot"] = .string(slot) }
        if create { input["create"] = .bool(true) }
        let result = try await call("code.terminalOpen", host: host, input: .object(input))
        return result["terminal"]?.int
    }

    /// The terminal's output after `since`, holding the request up to `wait` until there is some. `replay` reads what a
    /// shell already running drew before this reader attached.
    func terminalRead(_ session: String, since: Int, terminal: Int?, wait: Duration?, replay: Bool = false,
                      slot: String? = nil, writerID: String? = nil, host: String) async throws -> RemoteTerminalRead {
        var input: [String: JSONValue] = ["sessionId": .string(session), "since": .number(Double(since))]
        if let terminal { input["terminal"] = .number(Double(terminal)) }
        if let wait { input["wait"] = .number(Double(Self.terminalWaitMilliseconds(wait))) }
        if replay { input["replay"] = .bool(true) }
        if let slot { input["slot"] = .string(slot) }
        if let writerID { input["writerId"] = .string(writerID) }
        return RemoteTerminalRead(json: try await call("code.terminalRead", host: host, input: .object(input)))
    }

    static func terminalWaitMilliseconds(_ wait: Duration) -> Int {
        let (seconds, attoseconds) = wait.components
        if seconds < -1 { return 0 }
        if seconds > 16 { return 15_000 }
        let milliseconds = seconds * 1_000 + attoseconds / 1_000_000_000_000_000
        return Int(min(max(milliseconds, 0), 15_000))
    }

    /// Types into the terminal: keys, pasted text or control sequences, as they are.
    /// Carries optional per-writer monotonic `seq` so retries after a lost response deduplicate on supporting Macs.
    @discardableResult
    func terminalWrite(_ session: String, data: String, slot: String? = nil,
                       writerID: String? = nil, seq: Int? = nil, terminal: Int? = nil, host: String) async throws -> RemoteTerminalWriteResult {
        var input: [String: JSONValue] = ["sessionId": .string(session), "data": .string(data)]
        if let slot { input["slot"] = .string(slot) }
        if let writerID { input["writerId"] = .string(writerID) }
        if let seq, seq >= 1 { input["seq"] = .number(Double(seq)) }
        if let terminal { input["terminal"] = .number(Double(terminal)) }
        return RemoteTerminalWriteResult(json: try await call("code.terminalWrite", host: host, input: .object(input)))
    }

    func terminalResize(_ session: String, cols: Int, rows: Int, slot: String? = nil, host: String) async throws {
        var input: [String: JSONValue] = ["sessionId": .string(session), "cols": .number(Double(cols)), "rows": .number(Double(rows))]
        if let slot { input["slot"] = .string(slot) }
        _ = try await call("code.terminalResize", host: host, input: .object(input))
    }

    /// Ends the chat's shell, as the desktop's trash button does; its saved screen goes with it.
    func terminalClose(_ session: String, slot: String? = nil, host: String) async throws {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let slot { input["slot"] = .string(slot) }
        _ = try await call("code.terminalClose", host: host, input: .object(input))
    }

    /// Opens a bidirectional terminal stream over the shared sealed channel when the Mac advertises `terminal-stream-v1`.
    /// Callers must check host capabilities before calling so older relays never close the channel on an unknown path.
    func terminalStream(_ session: String, cols: Int, rows: Int, slot: String? = nil, create: Bool = false,
                        since: Int = 0, writerID: String? = nil, host: String) async throws -> (any RemoteSocketTransport)? {
        let encodedSession = session.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? session
        var query = ["cols=\(cols)", "rows=\(rows)", "since=\(since)"]
        if let slot, let encodedSlot = slot.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            query.append("slot=\(encodedSlot)")
        }
        if create { query.append("create=1") }
        if let writerID, let encodedWriter = writerID.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            query.append("writerId=\(encodedWriter)")
        }
        let path = "/code/terminal/\(encodedSession)?\(query.joined(separator: "&"))"
        return try await sharedStream(host: host, path: path)
    }

    /// Git actions on the Mac chat's repository (branch/worktree, commit via commitPreview + gitAction, push, pull request).
    func gitBranch(_ session: String, name: String? = nil, base: String? = nil, commandID: String? = nil, host: String) async throws -> JSONValue {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { input["name"] = .string(name.trimmingCharacters(in: .whitespacesAndNewlines)) }
        if let base, !base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { input["base"] = .string(base.trimmingCharacters(in: .whitespacesAndNewlines)) }
        if let commandID, !commandID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { input["commandId"] = .string(commandID.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return try await call("code.branch", host: host, input: .object(input))
    }

    /// Reads opt-in Verify-on-Stop configuration for a chat or Project (`sessions.getVerifyOnStop`). Returns nil on older Macs.
    func verifyOnStop(sessionID: String? = nil, projectID: String? = nil, host: String) async throws -> RemoteVerifyOnStopConfig? {
        var input: [String: JSONValue] = [:]
        if let sessionID { input["sessionId"] = .string(sessionID) }
        if let projectID { input["projectId"] = .string(projectID) }
        do {
            return RemoteVerifyOnStopConfig(json: try await call("sessions.getVerifyOnStop", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Updates opt-in Verify-on-Stop configuration for a chat or Project (`sessions.setVerifyOnStop`).
    /// Pass `clearOverride: true` to clear a chat-level override (`config: null`) and inherit the Project setting.
    @discardableResult
    func setVerifyOnStop(sessionID: String? = nil, projectID: String? = nil, enabled: Bool,
                         commands: [String]? = nil, autoDetect: Bool? = nil, timeoutMs: Int? = nil,
                         runOnReadOnly: Bool? = nil, clearOverride: Bool = false, host: String) async throws -> RemoteVerifyOnStopConfig {
        var input: [String: JSONValue] = [:]
        if let sessionID { input["sessionId"] = .string(sessionID) }
        if let projectID { input["projectId"] = .string(projectID) }
        if clearOverride {
            input["config"] = .null
        } else {
            input["enabled"] = .bool(enabled)
            if let commands {
                let cleaned = RemoteVerifyOnStopConfig.sanitizedCommands(commands)
                input["commands"] = .array(cleaned.map(JSONValue.string))
            }
            if let autoDetect { input["autoDetect"] = .bool(autoDetect) }
            if let timeoutMs { input["timeoutMs"] = .number(Double(RemoteVerifyOnStopConfig.clampedTimeout(timeoutMs))) }
            if let runOnReadOnly { input["runOnReadOnly"] = .bool(runOnReadOnly) }
        }
        return RemoteVerifyOnStopConfig(json: try await call("sessions.setVerifyOnStop", host: host, input: .object(input)))
    }

    /// Runs Mixture-of-Agents (`sessions.runMoa`) across multiple models and synthesizes a combined answer.
    func runMoa(in session: String, prompt: String,
                models: [RemoteModelSelection] = [], synthesizer: RemoteModelSelection? = nil,
                host: String) async throws -> RemoteMoaResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "prompt": .string(prompt),
        ]
        if !models.isEmpty {
            input["models"] = .array(models.map { ["provider": .string($0.provider), "modelId": .string($0.modelId)] })
        }
        if let synthesizer {
            input["synthesizer"] = ["provider": .string(synthesizer.provider), "modelId": .string(synthesizer.modelId)]
        }
        let result = try await call("sessions.runMoa", host: host, input: .object(input))
        return RemoteMoaResult(json: result)
    }

    /// Lists custom slash commands discovered on the Mac (`projects.listAgentFiles`). Falls back cleanly to `[]` on older Macs.
    func listAgentCommands(projectID: String? = nil, host: String) async throws -> [RemoteAgentCommand] {
        let input: [String: JSONValue] = [
            "projectId": projectID.map(JSONValue.string) ?? .null,
        ]
        do {
            let result = try await call("projects.listAgentFiles", host: host, input: .object(input))
            return (result["commands"]?.array ?? []).compactMap(RemoteAgentCommand.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    func gitCommit(_ session: String, message: String? = nil, host: String) async throws -> JSONValue {
        let preview = try await call("code.commitPreview", host: host, input: ["sessionId": .string(session)])
        let files = preview["files"]?.array ?? []
        guard !files.isEmpty else { throw RemoteError(code: "BAD_REQUEST", message: "Nothing to commit.") }
        guard let revision = preview["revision"]?.string, !revision.isEmpty else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t send a checkout revision for committing.")
        }
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "action": .string("commit"),
            "scope": .object(["all": .bool(true)]),
            "revision": .string(revision),
        ]
        if let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["message"] = .string(message.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return try await call("code.gitAction", host: host, input: .object(input))
    }

    func gitPush(_ session: String, host: String) async throws -> JSONValue {
        try await call("code.push", host: host, input: ["sessionId": .string(session)])
    }

    func gitPullRequest(_ session: String, title: String? = nil, body: String? = nil, host: String) async throws -> JSONValue {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let title, !title.isEmpty { input["title"] = .string(title) }
        if let body, !body.isEmpty { input["body"] = .string(body) }
        return try await call("code.pullRequest", host: host, input: .object(input))
    }

    /// Reads full details (prompt, rrule, revision) for one routine on the paired Mac (`routines.get`).
    func macRoutine(_ routineID: String, host: String) async throws -> RemoteRoutine? {
        let result = try await call("routines.get", host: host, input: ["routineId": .string(routineID)])
        return result.isNull ? nil : RemoteRoutine(json: result)
    }

    /// Creates a device routine directly on the paired Mac (`routines.create`), aligned with desktop `routines.mjs`.
    func createMacRoutine(host: String, name: String, prompt: String, rrule: String, status: String? = nil,
                          projectID: String? = nil, environment: String = "device") async throws -> RemoteRoutine {
        var input: [String: JSONValue] = [
            "environment": .string(environment),
            "name": .string(name),
            "prompt": .string(prompt),
            "rrule": .string(rrule),
        ]
        if let status { input["status"] = .string(status) }
        if let projectID { input["projectId"] = .string(projectID) }
        let result = try await call("routines.create", host: host, input: .object(input))
        guard let routine = RemoteRoutine(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac created the routine but sent back something unexpected.")
        }
        return routine
    }

    /// Updates a routine on the paired Mac (`routines.update`), carrying `revision` for synced routines.
    func updateMacRoutine(host: String, routineID: String, revision: Int? = nil, name: String? = nil, prompt: String? = nil,
                          rrule: String? = nil, status: String? = nil) async throws -> RemoteRoutine {
        var input: [String: JSONValue] = ["routineId": .string(routineID)]
        if let revision { input["revision"] = .number(Double(revision)) }
        if let name { input["name"] = .string(name) }
        if let prompt { input["prompt"] = .string(prompt) }
        if let rrule { input["rrule"] = .string(rrule) }
        if let status { input["status"] = .string(status) }
        let result = try await call("routines.update", host: host, input: .object(input))
        guard let routine = RemoteRoutine(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac updated the routine but sent back something unexpected.")
        }
        return routine
    }

    /// Pauses or resumes a routine on the paired Mac (`routines.update` with `status` + `revision`).
    func setMacRoutineStatus(host: String, routineID: String, revision: Int? = nil, active: Bool) async throws -> RemoteRoutine {
        try await updateMacRoutine(host: host, routineID: routineID, revision: revision, status: active ? "active" : "paused")
    }

    /// Deletes a routine on the paired Mac (`routines.delete`), carrying `revision` for synced routines.
    func deleteMacRoutine(host: String, routineID: String, revision: Int? = nil) async throws {
        var input: [String: JSONValue] = ["routineId": .string(routineID)]
        if let revision { input["revision"] = .number(Double(revision)) }
        _ = try await call("routines.delete", host: host, input: .object(input))
    }

    func resolve(_ suspension: RemoteSuspension, in session: String, host: String, with response: RemoteSuspensionResponse) async throws {
        _ = try await call("sessions.resolveSuspension", host: host, input: [
            "sessionId": .string(session), "toolCallId": .string(suspension.toolCallID), "suspensionId": .string(suspension.id), "response": response.json,
        ])
    }

    func reject(_ suspension: RemoteSuspension, in session: String, host: String, reason: String) async throws {
        _ = try await call("sessions.rejectSuspension", host: host, input: [
            "sessionId": .string(session), "toolCallId": .string(suspension.toolCallID), "suspensionId": .string(suspension.id), "error": .string(reason),
        ])
    }

    func projects(host: String, retrying: Bool = true) async throws -> [RemoteProject] {
        let result = try await call("projects.list", host: host, retrying: retrying)
        return try Self.catalogRows(result, key: "projects", decode: RemoteProject.init(json:))
    }

    func unarchiveProject(_ project: String, host: String) async throws {
        _ = try await call("projects.unarchive", host: host, input: ["projectId": .string(project)])
    }

    func setDictationVocabulary(_ words: [String], project: String, host: String) async throws -> [String] {
        let result = try await call("projects.setDictationVocabulary", host: host, input: [
            "id": .string(project), "words": .array(words.map(JSONValue.string)),
        ])
        guard let words = result["words"]?.array, words.allSatisfy({ $0.string != nil }) else {
            throw RemoteError(code: "INVALID_RESPONSE", message: "Your Mac couldn’t confirm the saved vocabulary.")
        }
        return words.compactMap(\.string)
    }

    func readContextFile(_ fileName: String, host: String) async throws -> String {
        let result = try await call("settings.readContextFile", host: host, input: ["fileName": .string(fileName)])
        return result["content"]?.string ?? ""
    }

    func writeContextFile(_ fileName: String, content: String, host: String) async throws {
        _ = try await call("settings.writeContextFile", host: host, input: ["fileName": .string(fileName), "content": .string(content)])
    }

    func agentInstructions(host: String) async throws -> RemoteAgentInstructions {
        RemoteAgentInstructions.parse(try await readContextFile("AGENTS.md", host: host))
    }

    func saveAgentInstructions(_ instructions: RemoteAgentInstructions, text: String, host: String) async throws {
        try await writeContextFile("AGENTS.md", content: instructions.formatted(text: text), host: host)
    }

    func models(host: String, retrying: Bool = true) async throws -> [RemoteModel] {
        let result = try await call("models.listAvailable", host: host, retrying: retrying)
        var seen = Set<String>()
        return try Self.catalogRows(result, key: "models", decode: RemoteModel.init(json:)).filter { seen.insert($0.key).inserted }
    }

    private static func catalogRows<Row>(_ result: JSONValue, key: String, decode: (JSONValue) -> Row?) throws -> [Row] {
        guard let entries = result.array ?? result[key]?.array else { throw invalidCatalog }
        let rows = entries.compactMap(decode)
        guard entries.isEmpty || !rows.isEmpty else { throw invalidCatalog }
        return rows
    }

    static var invalidCatalog: RemoteError {
        RemoteError(code: "INVALID_RESPONSE", message: "Your Mac sent an incomplete catalog. Try again in a moment.")
    }

    func browserProfiles(host: String) async throws -> [RemoteBrowserProfile] {
        let result = try await call("cli.browserProfiles", host: host, input: [:])
        return (result.array ?? result["profiles"]?.array ?? []).compactMap(RemoteBrowserProfile.init(json:))
    }

    func replStart(host: String, profileID: String? = nil) async throws -> RemoteRepl {
        let result = try await call("cli.replStart", host: host, input: profileID.map { ["profileId": .string($0)] } ?? [:])
        guard let id = result["id"]?.text else { throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac couldn't open a browser session.") }
        return RemoteRepl(id: id, idempotentRuns: result["idempotentRuns"]?.bool ?? false)
    }

    func replRun(_ code: String, in repl: RemoteRepl, host: String) async throws -> RemoteReplResult {
        var input: [String: JSONValue] = ["id": .string(repl.id), "code": .string(code)]
        if repl.idempotentRuns { input["runId"] = .string(UUID().uuidString) }
        let result = try await call("cli.replRun", host: host, input: .object(input))
        let parts = result["content"]?.array ?? []
        return RemoteReplResult(
            text: parts.compactMap { $0["type"]?.string == "text" ? $0["text"]?.string : nil }.joined(separator: "\n"),
            imageCount: parts.filter { $0["type"]?.string == "image" }.count,
            error: result["error"]?.text,
            elapsedMs: result["elapsedMs"]?.int ?? 0
        )
    }

    func replClose(_ repl: RemoteRepl, host: String) async {
        _ = try? await call("cli.replClose", host: host, input: ["accountId": 0, "id": .string(repl.id)])
    }
}
