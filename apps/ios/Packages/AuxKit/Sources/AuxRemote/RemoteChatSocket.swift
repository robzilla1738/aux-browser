import Foundation
import Synchronization

/// What a coding CLI or native sub-agent says while it runs (`cliAgent` in a stream checkpoint or `tool_execution_update`).
public struct RemoteCliAgentActivity: Sendable, Equatable {
    public var startedAt: Date?
    public var steps: Int
    public var provider: String?
    public var interrupted: Bool
    public var model: RemoteModelSelection?
    public var endedAt: Date?
    public var latestAction: String?
    public var taskID: String?
    public var isNative: Bool
    public var status: String?

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        startedAt = json["startedAt"]?.date
        steps = json["steps"]?.int ?? 0
        provider = json["provider"]?.text
        interrupted = json["interrupted"]?.bool ?? false
        model = RemoteModelSelection(json: json["model"])
        endedAt = json["endedAt"]?.date
        latestAction = json["latestAction"]?.text
        taskID = json["taskId"]?.text
        isNative = json["native"]?.bool ?? false
        status = json["status"]?.text
    }

    /// The activity in the shape `RemoteChatItem.Subagent` already reads from a tool result.
    public var json: JSONValue {
        var value: [String: JSONValue] = [:]
        if let startedAt { value["startedAt"] = .number(startedAt.timeIntervalSince1970 * 1000) }
        if steps > 0 { value["steps"] = .number(Double(steps)) }
        if let provider { value["provider"] = .string(provider) }
        if interrupted { value["interrupted"] = true }
        if let model { value["model"] = .object(["provider": .string(model.provider), "modelId": .string(model.modelId),
                                                 "thinkingLevel": .string(model.thinkingLevel), "fastMode": .bool(model.fastMode)]) }
        if let endedAt { value["endedAt"] = .number(endedAt.timeIntervalSince1970 * 1000) }
        if let latestAction { value["latestAction"] = .string(latestAction) }
        if let taskID { value["taskId"] = .string(taskID) }
        if isNative { value["native"] = true }
        if let status { value["status"] = .string(status) }
        return .object(value)
    }
}

/// A live coding-CLI agent keyed by the `subagent` tool call that started it.
public struct RemoteLiveCliAgent: Sendable, Equatable {
    public var arguments: JSONValue
    public var activity: RemoteCliAgentActivity

    public init?(json: JSONValue?) {
        guard let json, let activity = RemoteCliAgentActivity(json: json["cliAgent"]) else { return nil }
        arguments = json["args"] ?? .object([:])
        self.activity = activity
    }
}

/// The live state a replay-gap snapshot carries when the phone asks for checkpoints.
public struct RemoteStreamCheckpoint: Sendable, Equatable {
    public struct Retry: Sendable, Equatable {
        public var attempt: Int
        public var maxAttempts: Int
        public var delayMs: Int
        public var errorMessage: String
    }

    public struct Compaction: Sendable, Equatable {
        public var status: String
        public var errorMessage: String?
    }

    public var runID: String?
    public var seq: Int
    public var live: RemoteMessage?
    public var retry: Retry?
    public var compaction: Compaction?
    public var cliAgents: [String: RemoteLiveCliAgent]

    public init?(json: JSONValue?) {
        guard let json, let seq = json["seq"]?.int else { return nil }
        runID = json["runId"]?.text
        self.seq = seq
        live = json["live"].flatMap(RemoteMessage.init(json:))
        if let retry = json["retry"], let attempt = retry["attempt"]?.int {
            self.retry = Retry(attempt: attempt, maxAttempts: retry["maxAttempts"]?.int ?? 0,
                               delayMs: retry["delayMs"]?.int ?? 0, errorMessage: retry["errorMessage"]?.text ?? "")
        }
        if let compaction = json["compaction"], let status = compaction["status"]?.string {
            self.compaction = Compaction(status: status, errorMessage: compaction["errorMessage"]?.text)
        }
        cliAgents = json["cliAgents"]?.object?.compactMapValues { RemoteLiveCliAgent(json: $0) } ?? [:]
    }
}

/// The compact persisted rows and live checkpoint the Mac sends after a replay gap.
public struct RemoteChatSnapshot: Sendable, Equatable {
    public var rows: [RemoteMessage]
    public var truncated: Bool
    public var status: String?
    public var checkpoint: RemoteStreamCheckpoint?

    public init?(json: JSONValue) {
        guard let rawRows = json["rows"]?.array else { return nil }
        // Settled turns are already shown from the phone's revisioned history. The compact rows only repair the active
        // turn, whose boundary is its written lifecycle row; if that boundary fell outside the compact tail, the usual
        // active-messages reload supplies the rows instead of guessing and duplicating older turns.
        let boundary = rawRows.lastIndex { row in
            row["msg"]?["role"]?.string == "turn-lifecycle" && row["msg"]?["event"]?.string == "started"
        }
        let active = boundary.map { Array(rawRows[rawRows.index(after: $0)...]) } ?? []
        rows = active.compactMap { row -> RemoteMessage? in
            guard var message = row["msg"].flatMap(RemoteMessage.init(json:)) else { return nil }
            if message.id == nil { message.id = row["id"]?.text }
            return message
        }.filter { $0.role != "turn-lifecycle" }
        truncated = json["truncated"]?.bool ?? false
        status = json["status"]?.string
        checkpoint = RemoteStreamCheckpoint(json: json["checkpoint"])
    }
}

/// Live stdout/stderr frame streamed by the Mac's `CommandOutputHub` for an expanded command step.
public struct RemoteCommandOutput: Sendable, Equatable {
    public enum Mode: String, Sendable, Equatable {
        case append, replace
    }

    public var sessionID: String
    public var toolCallID: String
    public var mode: Mode
    public var data: String
    public var totalBytes: Int
    public var truncated: Bool

    public init(sessionID: String, toolCallID: String, mode: Mode, data: String, totalBytes: Int, truncated: Bool = false) {
        self.sessionID = sessionID
        self.toolCallID = toolCallID
        self.mode = mode
        self.data = data
        self.totalBytes = totalBytes
        self.truncated = truncated
    }

    public init?(json: JSONValue) {
        guard let toolCallID = json["toolCallId"]?.text, !toolCallID.isEmpty,
              let mode = json["mode"]?.string.flatMap(Mode.init(rawValue:)) else { return nil }
        let data = json["data"]?.string ?? ""
        self.init(
            sessionID: json["sessionId"]?.text ?? "",
            toolCallID: toolCallID,
            mode: mode,
            data: data,
            totalBytes: json["totalBytes"]?.int ?? data.utf8.count,
            truncated: json["truncated"]?.bool ?? false
        )
    }
}

/// What the Mac's chat socket sends (`/agents/chat/{session}`).
public enum RemoteChatFrame: Sendable, Equatable {
    case ready(running: Bool)
    case event(runID: String, seq: Int, event: JSONValue)
    case ack(commandID: String, duplicate: Bool)
    /// The Mac no longer has every event after our cursor; reload its stored transcript.
    case resync
    case error(message: String, commandID: String?)
    case snapshot(RemoteChatSnapshot)
    case ping
    /// A coding CLI's live status for the chat: retries, usage limits and how full its context is.
    case cliStatus(RemoteCLIStatus)
    /// Live stdout/stderr chunk from `CommandOutputHub` for an expanded tool call.
    case commandOutput(RemoteCommandOutput)

    /// The Mac has no such chat (any more): it says so, then closes the socket (1008), and says so again on every reopen.
    public var isChatGone: Bool {
        if case .error(let message, nil) = self { return message.hasPrefix("Session not found") }
        return false
    }

    public init?(text: String) {
        guard let json = try? RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8)) else { return nil }
        self.init(json: json)
    }

    public init?(json: JSONValue) {
        switch json["op"]?.string {
        case "ready": self = .ready(running: json["running"]?.bool ?? false)
        case "event":
            guard let event = json["event"], event["type"]?.string != nil else { return nil }
            self = .event(runID: json["runId"]?.string ?? "", seq: json["seq"]?.int ?? 0, event: event)
        case "ack": self = .ack(commandID: json["commandId"]?.string ?? "", duplicate: json["duplicate"]?.bool ?? false)
        case "resync": self = .resync
        case "error": self = .error(message: json["message"]?.text ?? "Your Mac couldn't run that.", commandID: json["commandId"]?.text)
        case "snapshot":
            guard let snapshot = RemoteChatSnapshot(json: json) else { return nil }
            self = .snapshot(snapshot)
        case "ping": self = .ping
        case "cliStatus":
            guard let status = json["status"].flatMap(RemoteCLIStatus.init(json:)) else { return nil }
            self = .cliStatus(status)
        case "commandOutput":
            guard let output = RemoteCommandOutput(json: json) else { return nil }
            self = .commandOutput(output)
        default: return nil
        }
    }
}

/// A coding CLI’s current status in its chat. Every
/// names only what it changes, and a restarted Mac knows nothing until the CLI's next turn.
public struct RemoteCLIStatus: Sendable, Equatable {
    public struct Retry: Sendable, Equatable {
        public var attempt: Int
        public var maxAttempts: Int?
        public var retryAt: Date?
        public var message: String
    }

    public struct Limit: Sendable, Equatable, Identifiable {
        public var id: String
        public var label: String
        public var usedPercent: Double
        public var resetsAt: Date?

        public init(id: String, label: String, usedPercent: Double, resetsAt: Date? = nil) {
            self.id = id
            self.label = label
            self.usedPercent = usedPercent
            self.resetsAt = resetsAt
        }
    }

    public struct Context: Sendable, Equatable {
        public var used: Int
        public var size: Int

        public init(used: Int, size: Int) {
            self.used = used
            self.size = size
        }

        public var fraction: Double { size > 0 ? min(1, Double(used) / Double(size)) : 0 }
    }

    public var provider: String?
    public var retry: Retry?
    public var limits: [Limit]
    public var context: Context?
    public var runtime: RemoteProviderRuntime?

    public init(provider: String? = nil, retry: Retry? = nil, limits: [Limit] = [], context: Context? = nil,
                runtime: RemoteProviderRuntime? = nil) {
        self.provider = provider
        self.retry = retry
        self.limits = limits
        self.context = context
        self.runtime = runtime
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        provider = json["provider"]?.string
        runtime = json["runtime"].flatMap(RemoteProviderRuntime.init(json:))
        let date: (JSONValue?) -> Date? = { value in
            if let number = value?.double { return Date(timeIntervalSince1970: number > 1e11 ? number / 1000 : number) }
            return value?.string.flatMap { try? Date($0, strategy: .iso8601) }
        }
        if let retry = json["retry"], let attempt = retry["attempt"]?.int {
            self.retry = Retry(attempt: attempt, maxAttempts: retry["maxAttempts"]?.int, retryAt: date(retry["retryAt"]),
                               message: retry["message"]?.text ?? "")
        }
        limits = (json["limits"]?.array ?? []).compactMap { limit in
            guard let percent = limit["usedPercent"]?.double else { return nil }
            let label = limit["label"]?.text ?? limit["kind"]?.text ?? "Limit"
            return Limit(id: limit["id"]?.text ?? label, label: label, usedPercent: percent, resetsAt: date(limit["resetsAt"]))
        }
        if let context = json["context"], let used = context["used"]?.int, let size = context["size"]?.int, size > 0 {
            self.context = Context(used: used, size: size)
        }
    }

    /// Nothing worth showing.
    public var isEmpty: Bool { retry == nil && limits.isEmpty && context == nil && runtime == nil }
}

/// What the phone sends: a message when idle, steer or queue while running, and interrupt.
public enum RemoteChatCommand: Sendable, Equatable {
    case prompt(String, attachments: [RemoteAttachment] = [])
    /// Folds the message into the current run.
    case steer(String, attachments: [RemoteAttachment] = [])
    /// Holds the message for when the run ends.
    case queue(String, attachments: [RemoteAttachment] = [])
    case resume
    case interrupt
    /// Subscribes this socket to live `commandOutput` frames for an expanded running command step.
    case subscribeOutput(toolCallID: String)
    /// Unsubscribes this socket from one command step's live output, or all steps when nil.
    case unsubscribeOutput(toolCallID: String? = nil)

    public var type: String {
        switch self {
        case .prompt: "prompt"
        case .steer: "steer"
        case .queue: "queue"
        case .resume: "continue"
        case .interrupt: "interrupt"
        case .subscribeOutput: "subscribe_output"
        case .unsubscribeOutput: "unsubscribe_output"
        }
    }

    public func envelope(id: String, at date: Date = .now, providerInvocations: [RemoteProviderInvocation] = [], worktreeCommandID: String? = nil) -> JSONValue {
        var command: [String: JSONValue] = ["type": .string(type)]
        switch self {
        case .prompt(let text, let attachments), .steer(let text, let attachments), .queue(let text, let attachments):
            command["message"] = RemoteMessage.prompt(text, attachments: attachments, at: date)
        case .subscribeOutput(let toolCallID):
            command["toolCallId"] = .string(toolCallID)
        case .unsubscribeOutput(let toolCallID):
            if let toolCallID { command["toolCallId"] = .string(toolCallID) }
        case .resume, .interrupt:
            break
        }
        if case .prompt = self, !providerInvocations.isEmpty {
            command["providerInvocations"] = .array(providerInvocations.map(\.json))
        }
        // Keep the precondition outside the command. Its original payload fingerprint
        // must still match a receipt committed before an app or daemon update.
        var frame: [String: JSONValue] = ["op": "command", "protocolVersion": 1, "commandId": .string(id), "command": .object(command)]
        if case .prompt = self, let worktreeCommandID { frame["worktreeCommandId"] = .string(worktreeCommandID) }
        return .object(frame)
    }

    /// The same message with these files, already in the chat's folder on the Mac.
    public func attaching(_ attachments: [RemoteAttachment]) -> RemoteChatCommand {
        switch self {
        case .prompt(let text, _): .prompt(text, attachments: attachments)
        case .steer(let text, _): .steer(text, attachments: attachments)
        case .queue(let text, _): .queue(text, attachments: attachments)
        case .resume, .interrupt, .subscribeOutput, .unsubscribeOutput: self
        }
    }
}

/// A text WebSocket. URLSession's in the app, a fake in tests.
public protocol RemoteSocketTransport: Sendable {
    func receive() async throws -> String
    func send(_ text: String) async throws
    func close()
}

public final class URLSessionSocketTransport: RemoteSocketTransport {
    private let socket: RemoteRelaySocket

    /// Through `channel`, the upgrade is sealed in Aux's post-quantum service channel.
    init(request: URLRequest, session: URLSession, channel: RemoteServiceChannel?) {
        socket = RemoteRelaySocket(request: request, session: session, channel: channel, maximumMessageSize: 32 * 1024 * 1024)
    }

    public func receive() async throws -> String {
        do {
            switch try await socket.task().receive() {
            case .string(let text): return text
            case .data(let data): return String(decoding: data, as: UTF8.self)
            @unknown default: return ""
            }
        } catch {
            let task = socket.started
            throw RemoteError.streamClosed(code: task?.closeCode.rawValue, reason: task?.closeReason.map { String(decoding: $0, as: UTF8.self) }) ?? error
        }
    }

    public func send(_ text: String) async throws {
        try await socket.task().send(.string(text))
    }

    public func close() {
        socket.close()
    }
}

/// A stream the Mac pings every 15 s (`PING_MS`, on the chat socket and the event bus alike, from the Mac's own daemon in
/// 579). Once it has pinged, one that says nothing for `limit` is gone, whatever its connection reports, as a Mac that
/// slept on the private network leaves it: it's closed, so its reader fails into its reconnect loop instead of showing a
/// live link that isn't. Its reader arms it at the first ping, so an older Mac that never pings isn't cut off.
final class SilenceLimitedSocket: RemoteSocketTransport {
    private struct State {
        var heard = ContinuousClock.now
        var silent = false
        var closed = false
        var watchdog: Task<Void, Never>?
    }

    /// Three missed pings.
    static let limit: Duration = .seconds(45)
    static let silent = RemoteError(code: "STREAM_SILENT", message: "Your Mac stopped answering. Reconnecting.")
    private let transport: any RemoteSocketTransport
    private let limit: Duration
    private let state = Mutex(State())

    init(_ transport: any RemoteSocketTransport, limit: Duration = SilenceLimitedSocket.limit) {
        self.transport = transport
        self.limit = limit
    }

    /// The stream pings: from now on its silence counts. Later calls do nothing.
    func arm() {
        let limit = limit
        state.withLock { state in
            guard state.watchdog == nil, !state.closed else { return }
            state.watchdog = Task { [weak self] in
                var deadline = ContinuousClock.now + limit
                while !Task.isCancelled {
                    try? await Task.sleep(until: deadline, clock: .continuous)
                    guard !Task.isCancelled, let self, let next = self.stillHeard() else { return }
                    deadline = next
                }
            }
        }
    }

    deinit { state.withLock { $0.watchdog?.cancel() } }

    /// When to look again, or nil once the stream has gone quiet and been closed.
    private func stillHeard() -> ContinuousClock.Instant? {
        let next = state.withLock { state -> ContinuousClock.Instant? in
            guard !state.silent else { return nil }
            if ContinuousClock.now - state.heard < limit { return state.heard + limit }
            state.silent = true
            return nil
        }
        if next == nil { transport.close() }
        return next
    }

    func receive() async throws -> String {
        do {
            let text = try await transport.receive()
            state.withLock { $0.heard = .now }
            return text
        } catch {
            if state.withLock({ $0.silent }) { throw Self.silent }
            throw error
        }
    }

    func send(_ text: String) async throws { try await transport.send(text) }

    func close() {
        state.withLock { state in
            state.closed = true
            state.watchdog?.cancel()
        }
        transport.close()
    }
}

/// Passes a transport's failures to `failed` before they reach the reader.
final class WatchedSocket: RemoteSocketTransport {
    private let transport: any RemoteSocketTransport
    private let failed: @Sendable (any Error) -> Void

    init(transport: any RemoteSocketTransport, failed: @escaping @Sendable (any Error) -> Void) {
        self.transport = transport
        self.failed = failed
    }

    func receive() async throws -> String {
        do { return try await transport.receive() } catch {
            failed(error)
            throw error
        }
    }

    func send(_ text: String) async throws {
        do { try await transport.send(text) } catch {
            failed(error)
            throw error
        }
    }

    func close() { transport.close() }
}

/// One open chat socket: frames in, commands out.
public final class RemoteChatSocket: Sendable {
    private typealias Receipt = AsyncThrowingStream<Void, any Error>.Continuation
    private let transport: SilenceLimitedSocket
    // A nil table means the socket closed and no more receipts can arrive.
    private let receipts = Mutex<[String: Receipt]?>([:])
    /// Ephemeral `subscribe_output` / `unsubscribe_output` command IDs whose ack/unsupported errors are absorbed
    /// so older Macs never surface a fake chat error banner.
    private let ephemeralOutputCommands = Mutex<(ids: Set<String>, supported: Bool)>(([], true))
    public var isClosed: Bool { receipts.withLock { $0 == nil } }

    public convenience init(transport: any RemoteSocketTransport) {
        self.init(transport: transport, silenceLimit: SilenceLimitedSocket.limit)
    }

    init(transport: any RemoteSocketTransport, silenceLimit: Duration) {
        self.transport = SilenceLimitedSocket(transport, limit: silenceLimit)
    }

    public var frames: AsyncThrowingStream<RemoteChatFrame, any Error> {
        let transport = transport
        return AsyncThrowingStream { continuation in
            let reader = Task { [self] in
                do {
                    while !Task.isCancelled {
                        let text = try await transport.receive()
                        guard let frame = RemoteChatFrame(text: text) else { continue }
                        if frame == .ping { transport.arm() } else if !receiveReceipt(frame) { continuation.yield(frame) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : error)
                }
                close()
            }
            continuation.onTermination = { [self] _ in
                reader.cancel()
                close()
            }
        }
    }

    @discardableResult
    public func send(_ command: RemoteChatCommand, id: String = UUID().uuidString, at date: Date = .now,
                     providerInvocations: [RemoteProviderInvocation] = [], worktreeCommandID: String? = nil) async throws -> String {
        let data = try RemoteJSON.encoder.encode(command.envelope(id: id, at: date, providerInvocations: providerInvocations, worktreeCommandID: worktreeCommandID))
        try await transport.send(String(decoding: data, as: UTF8.self))
        return id
    }

    /// Best-effort live command stdout/stderr subscription for an expanded step; silent no-op on older Macs.
    public func subscribeOutput(_ toolCallID: String) async {
        guard !toolCallID.isEmpty, !isClosed else { return }
        let id = "sub-out-\(UUID().uuidString.lowercased())"
        let allowed = ephemeralOutputCommands.withLock { state -> Bool in
            guard state.supported else { return false }
            if state.ids.count > 128 { state.ids.removeAll(keepingCapacity: true) }
            state.ids.insert(id)
            return true
        }
        guard allowed else { return }
        _ = try? await send(.subscribeOutput(toolCallID: toolCallID), id: id)
    }

    /// Best-effort unsubscribe from one command step's live output (or all steps when nil).
    public func unsubscribeOutput(_ toolCallID: String? = nil) async {
        guard !isClosed else { return }
        let id = "unsub-out-\(UUID().uuidString.lowercased())"
        let allowed = ephemeralOutputCommands.withLock { state -> Bool in
            guard state.supported else { return false }
            if state.ids.count > 128 { state.ids.removeAll(keepingCapacity: true) }
            state.ids.insert(id)
            return true
        }
        guard allowed else { return }
        _ = try? await send(.unsubscribeOutput(toolCallID: toolCallID), id: id)
    }

    /// Uses a dedicated socket. It can reconnect with the same ID and payload until the Mac acknowledges admission.
    public func admitPrompt(_ text: String, attachments: [RemoteAttachment], id: String, at date: Date,
                            providerInvocations: [RemoteProviderInvocation] = [], worktreeCommandID: String? = nil, beforeSend: @escaping @Sendable () async throws -> Void) async throws {
        defer { close() }
        try await waitForAdmission { [self] in
            var sent = false
            for try await frame in frames {
                switch frame {
                case .ready where !sent:
                    try await beforeSend()
                    try Task.checkCancellation()
                    try await send(.prompt(text, attachments: attachments), id: id, at: date, providerInvocations: providerInvocations, worktreeCommandID: worktreeCommandID)
                    sent = true
                case .ack(let commandID, _) where sent && commandID == id:
                    return true
                case .error(let message, let commandID?) where commandID == id:
                    throw RemoteError(code: "PROMPT_REFUSED", message: message)
                // Before `ready` the Mac couldn't open the chat (it's gone, or its stream couldn't resume), so nothing was
                // sent. After it, an error without an id is about the chat, not this prompt: the Mac says so of a chat whose
                // last run stopped, right after `ready`, and goes on to take the prompt.
                case .error(let message, nil) where !sent:
                    throw RemoteError(code: "PROMPT_REFUSED", message: message)
                default:
                    continue
                }
            }
            return false
        }
    }

    /// Dedicated one-shot send: waits for `.ready`, sends `.steer` while running (when `steerWhenRunning` is true)
    /// or `.prompt`, and waits for the Mac's matching `.ack` before closing. Throws on `.error`, premature EOF, or timeout.
    public func admitMessage(_ text: String, steerWhenRunning: Bool = true, id: String = UUID().uuidString, at date: Date = .now) async throws {
        defer { close() }
        try await waitForAdmission { [self] in
            var sent = false
            for try await frame in frames {
                switch frame {
                case .ready(let running) where !sent:
                    try Task.checkCancellation()
                    try await send(steerWhenRunning && running ? .steer(text) : .prompt(text), id: id, at: date)
                    sent = true
                case .ack(let commandID, _) where sent && commandID == id:
                    return true
                case .error(let message, let commandID?) where commandID == id:
                    throw RemoteError(code: "PROMPT_REFUSED", message: message)
                case .error(let message, nil) where !sent:
                    throw RemoteError(code: "PROMPT_REFUSED", message: message)
                default:
                    continue
                }
            }
            throw RemoteError(
                code: "DISCONNECTED",
                message: sent ? "Connection closed before your Mac acknowledged the message." : "Connection closed before your Mac was ready."
            )
        }
    }

    /// Sends over a ready socket whose frames the chat is already reading. The same reader dispatches the
    /// receipt without taking streaming events away from the chat or closing it when admission completes.
    public func admitLivePrompt(_ text: String, attachments: [RemoteAttachment], id: String, at date: Date,
                                providerInvocations: [RemoteProviderInvocation] = [], worktreeCommandID: String? = nil, beforeSend: @escaping @Sendable () async throws -> Void) async throws {
        let (stream, receipt) = AsyncThrowingStream<Void, any Error>.makeStream()
        try receipts.withLock { pending in
            guard pending != nil else { throw RemoteSealError.unavailable }
            if pending?[id] != nil { throw RemoteError(code: "CONFLICT", message: "This message is already being sent.") }
            pending?[id] = receipt
        }
        defer {
            _ = receipts.withLock { $0?.removeValue(forKey: id) }
            receipt.finish()
        }
        try await waitForAdmission { [self] in
            try await beforeSend()
            try Task.checkCancellation()
            try await send(.prompt(text, attachments: attachments), id: id, at: date, providerInvocations: providerInvocations, worktreeCommandID: worktreeCommandID)
            var iterator = stream.makeAsyncIterator()
            return try await iterator.next() != nil
        }
    }

    private func waitForAdmission(_ operation: @escaping @Sendable () async throws -> Bool) async throws {
        let admission = try await withThrowingTaskGroup(of: Bool.self) { group in
            group.addTask(operation: operation)
            group.addTask {
                try await Task.sleep(for: .seconds(20))
                return false
            }
            defer { group.cancelAll() }
            return try await group.next() ?? false
        }
        guard admission else { throw RemoteError(code: "HOST_RPC_TIMEOUT", message: "Your Mac didn’t acknowledge the message.") }
    }

    private func receiveReceipt(_ frame: RemoteChatFrame) -> Bool {
        switch frame {
        case .ack(let id, _):
            if ephemeralOutputCommands.withLock({ $0.ids.remove(id) != nil }) { return true }
            guard let receipt = receipts.withLock({ $0?[id] }) else { return false }
            receipt.yield(())
            receipt.finish()
        case .error(let message, let id?):
            let wasEphemeral = ephemeralOutputCommands.withLock { state -> Bool in
                guard state.ids.remove(id) != nil else { return false }
                if message.localizedCaseInsensitiveContains("unknown command") { state.supported = false }
                return true
            }
            if wasEphemeral { return true }
            guard let receipt = receipts.withLock({ $0?[id] }) else { return false }
            receipt.finish(throwing: RemoteError(code: "PROMPT_REFUSED", message: message))
        default:
            return false
        }
        return true
    }

    public func close() {
        let pending = receipts.withLock { receipts in
            defer { receipts = nil }
            return receipts
        }
        guard let pending else { return }
        for receipt in pending.values { receipt.finish(throwing: RemoteSealError.unavailable) }
        transport.close()
    }
}
