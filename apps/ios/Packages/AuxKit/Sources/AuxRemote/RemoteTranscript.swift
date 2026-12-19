import Foundation

/// A chat's messages as they stand, kept current by the chat socket's events. Replayed frames and the
/// Mac's copy of a message the phone already shows update it in place instead of adding it twice.
public struct RemoteTranscript: Sendable, Equatable {
    public struct Cursor: Sendable, Equatable {
        public var runID: String
        public var seq: Int
    }

    public enum Outcome: Sendable, Equatable {
        case unchanged, changed
        /// The run finished; reload the chat for its final state.
        case ended
        /// A forward sequence gap was detected (`seq > cursor.seq + 1`); resync from the Mac without dropping frames.
        case resyncNeeded
    }

    /// Live stdout/stderr buffer accumulated from `commandOutput` frames or `tool_execution_update` deltas.
    public struct LiveToolOutput: Sendable, Equatable {
        public var text: String
        public var totalBytes: Int
        public var truncated: Bool
        public var deferred: Bool

        public init(text: String = "", totalBytes: Int = 0, truncated: Bool = false, deferred: Bool = false) {
            self.text = text
            self.totalBytes = totalBytes
            self.truncated = truncated
            self.deferred = deferred
        }
    }

    public static let maxLiveToolOutputBytes = 512 * 1024

    public private(set) var messages: [RemoteMessage]
    public private(set) var isRunning = false
    public private(set) var workingSince: Date?
    public private(set) var runningTools: Set<String> = []
    /// Tool call id to whether it worked, from executions seen live.
    public private(set) var finishedTools: [String: Bool] = [:]
    /// Live stdout/stderr keyed by tool call id (from `CommandOutputHub` and `tool_execution_update`).
    public private(set) var liveToolOutputs: [String: LiveToolOutput] = [:]
    /// Coding-CLI and native subagents still live in this run, keyed by the call that started them.
    public private(set) var cliAgents: [String: RemoteLiveCliAgent] = [:]
    /// Live TTFT, tok/s, and cost telemetry streamed on `message_update` events for the active turn.
    public private(set) var liveTelemetry: RemoteLiveTelemetry?
    /// A passing state worth a line, like a retry.
    public private(set) var notice: String?
    public private(set) var error: String?
    public private(set) var cursor: Cursor?
    private var streaming: Int?
    private var localPrompts: [Int] = []
    /// Each streaming tool call's argument reader, by call id, so a delta reads only itself.
    private var argumentScanners: [String: PartialArgumentsScanner] = [:]
    /// The run ended with `agent_error`; an `agent_end` after it changes nothing more.
    private var endedInError = false

    public init(messages: [RemoteMessage] = []) {
        self.messages = messages
    }

    /// Replaces stored messages without discarding the in-progress reply that only the socket has.
    public mutating func load(_ history: [RemoteMessage], running: Bool, seen: [RemoteMessage] = [], startedAt: Date? = nil) {
        workingSince = startedAt ?? (running ? workingSince ?? Self.activeReplyDate(in: history) : nil)
        let liveReply = running ? streaming.flatMap { messages.indices.contains($0) ? messages[$0] : nil } : nil
        let localIndices = Set(localPrompts)
        let priorConfirmed = messages.enumerated().compactMap { offset, message in
            !localIndices.contains(offset) && message.isUser ? message : nil
        }
        var historyPool = history.filter(\.isUser)
        var available = historyPool
        for message in seen where message.isUser {
            if let overlap = historyPool.firstIndex(where: { existing in
                if let existingID = existing.id, let seenID = message.id { return existingID == seenID }
                return existing.text == message.text && existing.timestamp == message.timestamp
            }) {
                historyPool.remove(at: overlap)
            } else {
                available.append(message)
            }
        }
        for confirmed in priorConfirmed {
            if let match = available.firstIndex(where: { $0.text == confirmed.text && $0.timestamp == confirmed.timestamp })
                ?? (confirmed.timestamp == nil ? available.firstIndex(where: { $0.text == confirmed.text }) : nil) {
                available.remove(at: match)
            }
        }
        var pending: [RemoteMessage] = []
        for index in localPrompts where messages.indices.contains(index) {
            let prompt = messages[index]
            let match = available.firstIndex { candidate in
                guard candidate.text == prompt.text else { return false }
                if let promptDate = prompt.timestamp, let candidateDate = candidate.timestamp {
                    return candidateDate.timeIntervalSince(promptDate) >= -0.001
                }
                return true
            }
            if let match {
                available.remove(at: match)
            } else {
                pending.append(prompt)
            }
        }
        messages = history
        localPrompts = []
        for prompt in pending {
            localPrompts.append(messages.count)
            messages.append(prompt)
        }
        if let liveReply {
            if let date = liveReply.timestamp, let index = messages.indices.last,
               messages[index].isAssistant, messages[index].timestamp == date {
                streaming = index
                messages[index] = liveReply
            } else {
                streaming = messages.count
                messages.append(liveReply)
            }
        } else {
            streaming = nil
        }
        argumentScanners = [:]
        isRunning = running
        if !running {
            runningTools = []
            cliAgents = [:]
            notice = nil
        }
    }

    private static func activeReplyDate(in history: [RemoteMessage]) -> Date? {
        guard let user = history.lastIndex(where: \.isUser) else { return nil }
        return history.dropFirst(user + 1).first { $0.isAssistant && $0.timestamp != nil }?.timestamp
    }

    /// The prompts sent from here that show as bubbles until the Mac's history has them.
    public var localPromptTexts: [String] {
        localPrompts.compactMap { messages.indices.contains($0) ? messages[$0].text : nil }
    }

    /// Shows a message right away, before the Mac echoes it. Repeating the same optimistic send is a no-op.
    public mutating func appendLocalPrompt(_ text: String, attachments: [RemoteAttachment] = [], at date: Date = .now) {
        guard !localPrompts.contains(where: { index in
            messages.indices.contains(index) && messages[index].text == text && messages[index].timestamp == date
        }) else { return }
        localPrompts.append(messages.count)
        messages.append(.user(text, attachments: attachments, at: date))
        error = nil
    }

    /// Takes back the prompt just shown, while it's still the last thing here and the Mac never took it. → its text.
    public mutating func withdrawLocalPrompt() -> String? {
        guard let index = localPrompts.last, index == messages.count - 1 else { return nil }
        localPrompts.removeLast()
        return messages.removeLast().text
    }

    /// Removes a specific optimistic outbox prompt that was cancelled before the Mac echoed it.
    @discardableResult
    public mutating func withdrawLocalPrompt(text: String, at date: Date) -> Bool {
        guard let slot = localPrompts.firstIndex(where: { index in
            messages.indices.contains(index) && messages[index].text == text && messages[index].timestamp == date
        }) else { return false }
        let removed = localPrompts.remove(at: slot)
        messages.remove(at: removed)
        for i in localPrompts.indices where localPrompts[i] > removed { localPrompts[i] -= 1 }
        if let s = streaming {
            if s == removed { streaming = nil } else if s > removed { streaming = s - 1 }
        }
        return true
    }

    public mutating func setRunning(_ running: Bool) {
        isRunning = running
        if !running {
            workingSince = nil
            streaming = nil
            argumentScanners = [:]
            runningTools = []
            cliAgents = [:]
            liveTelemetry = nil
            notice = nil
        }
    }

    /// Decides whether a settled `RemoteSession` record from the Mac's feed should settle an open chat that
    /// still appears to be running locally. Compares Mac-to-Mac timestamps so phone/Mac clock skew never blocks
    /// settlement, while still ignoring stale pre-turn snapshots.
    public static func shouldSettleRunning(
        previousStatus: RemoteSessionStatus,
        previousUpdatedAt: Date?,
        recordUpdatedAt: Date?,
        workingSince: Date?,
        now: Date = .now
    ) -> Bool {
        if let prev = previousUpdatedAt, let next = recordUpdatedAt {
            if next < prev { return false }
            if !previousStatus.isSettled { return true }
            return next > prev
        }
        if !previousStatus.isSettled {
            return true
        }
        if let workingSince, now.timeIntervalSince(workingSince) < 2.0 {
            return false
        }
        return true
    }

    /// Hydrates real Mac transcript row IDs from `sessions.messageRows` onto messages that do not already carry one.
    public mutating func applyMessageRows(_ rows: [RemoteMessageRow]) {
        guard !rows.isEmpty else { return }
        messages = RemoteMessageRow.attachIDs(to: messages, from: rows)
    }

    public mutating func fail(_ message: String) {
        error = message
    }

    @discardableResult
    public mutating func apply(_ frame: RemoteChatFrame) -> Outcome {
        switch frame {
        case .ready(let running):
            isRunning = running
            if !running { workingSince = nil }
            return .changed
        case .error(let message, _):
            error = message
            return .changed
        case .ack, .ping, .resync, .cliStatus:
            return .unchanged
        case .commandOutput(let frame):
            return apply(commandOutput: frame)
        case .snapshot(let snapshot):
            return apply(snapshot)
        case .event(let runID, let seq, let event):
            if let cursor {
                if cursor.runID == runID {
                    if seq <= cursor.seq { return .unchanged }
                    if seq > cursor.seq + 1 { return .resyncNeeded }
                } else if seq > 1 {
                    return .resyncNeeded
                }
            }
            cursor = Cursor(runID: runID, seq: seq)
            return apply(event: event)
        }
    }

    private mutating func apply(commandOutput frame: RemoteCommandOutput) -> Outcome {
        let id = frame.toolCallID
        var current = liveToolOutputs[id] ?? LiveToolOutput()
        switch frame.mode {
        case .replace:
            let (capped, clipped) = Self.tailCapUTF8(frame.data, maxBytes: Self.maxLiveToolOutputBytes)
            current.text = capped
            current.totalBytes = max(frame.totalBytes, capped.utf8.count)
            current.truncated = frame.truncated || clipped
            current.deferred = false
        case .append:
            let combined = current.text + frame.data
            let (capped, clipped) = Self.tailCapUTF8(combined, maxBytes: Self.maxLiveToolOutputBytes)
            current.text = capped
            current.totalBytes = max(frame.totalBytes, current.totalBytes + frame.data.utf8.count)
            current.truncated = current.truncated || frame.truncated || clipped
            current.deferred = false
        }
        liveToolOutputs[id] = current
        return .changed
    }

    /// Keeps the last `maxBytes` UTF-8 bytes without splitting a multibyte scalar.
    private static func tailCapUTF8(_ text: String, maxBytes: Int) -> (String, Bool) {
        let utf8 = text.utf8
        guard utf8.count > maxBytes else { return (text, false) }
        let drop = utf8.count - maxBytes
        var start = utf8.index(utf8.startIndex, offsetBy: drop)
        while start < utf8.endIndex, (utf8[start] & 0b1100_0000) == 0b1000_0000 {
            start = utf8.index(after: start)
        }
        return (String(decoding: utf8[start...], as: UTF8.self), true)
    }

    private mutating func apply(_ snapshot: RemoteChatSnapshot) -> Outcome {
        let running = snapshot.status == "running" || snapshot.checkpoint?.live != nil
        if !snapshot.rows.isEmpty { load(snapshot.rows, running: running) }
        guard let checkpoint = snapshot.checkpoint else {
            cursor = nil
            if !running {
                setRunning(false)
            } else {
                isRunning = true
                if snapshot.rows.isEmpty {
                    workingSince = nil
                    streaming = nil
                }
                argumentScanners = [:]
                runningTools = []
                cliAgents = [:]
                notice = nil
            }
            return .changed
        }
        cursor = checkpoint.runID.map { Cursor(runID: $0, seq: checkpoint.seq) }
        cliAgents = checkpoint.cliAgents
        argumentScanners = [:]
        if let live = checkpoint.live, live.isAssistant {
            let index = upsert(live)
            streaming = index
            if workingSince == nil { workingSince = live.timestamp }
        } else {
            streaming = nil
        }
        if let retry = checkpoint.retry {
            let seconds = Int((Double(retry.delayMs) / 1000).rounded(.up))
            notice = "Retrying (attempt \(retry.attempt)) in \(seconds)s"
        } else if checkpoint.compaction?.status == "running" {
            notice = "Making room in the conversation"
        } else {
            notice = nil
        }
        isRunning = running
        return .changed
    }

    private mutating func apply(event: JSONValue) -> Outcome {
        switch event["type"]?.string {
        case "agent_start":
            isRunning = true
            endedInError = false
            error = nil
            notice = nil
        case "message_start":
            guard let message = Self.eventMessage(from: event) else { return .unchanged }
            let index = upsert(message)
            if message.isAssistant {
                streaming = index
                liveTelemetry = message.telemetry
                if workingSince == nil, isRunning { workingSince = message.timestamp }
            }
        case "message_update":
            var telemetryChanged = false
            if let telemetry = RemoteLiveTelemetry(json: event["telemetry"]), telemetry != liveTelemetry {
                liveTelemetry = telemetry
                telemetryChanged = true
            }
            let deltaOutcome = applyDelta(event["assistantMessageEvent"])
            return deltaOutcome != .unchanged ? deltaOutcome : (telemetryChanged ? .changed : .unchanged)
        case "message_end":
            guard var message = Self.eventMessage(from: event) else { return .unchanged }
            if message.isAssistant, message.telemetry == nil, let live = liveTelemetry {
                message.telemetry = live
            }
            // The end is the message that was streaming, even when the Mac stamps it anew (a coding CLI's reply is
            // stamped when its turn began while it streams, and when its tool ran once it ends): it replaces that one.
            if message.isAssistant, let index = streaming, messages.indices.contains(index), messages[index].isAssistant {
                if message.id == nil { message.id = messages[index].id }
                messages[index] = message
            } else {
                upsert(message)
            }
            if message.isToolResult, let id = message.toolCallID, message.details?["status"]?.string != "running" { cliAgents[id] = nil }
            if message.isAssistant {
                streaming = nil
                liveTelemetry = nil
                argumentScanners = [:]
            }
        case "tool_execution_update":
            guard let id = event["toolCallId"]?.text, !id.isEmpty else { return .unchanged }
            if event["toolName"]?.string == "subagent",
               var agent = RemoteLiveCliAgent(json: ["args": event["args"] ?? .object([:]), "cliAgent": event["partialResult"]?["details"]?["cliAgent"] ?? .null]) {
                if agent.activity.taskID == nil {
                    agent.activity.taskID = event["partialResult"]?["details"]?["taskId"]?.text ?? event["args"]?["taskId"]?.text
                }
                cliAgents[id] = agent
                return .changed
            }
            return applyToolOutputUpdate(id: id, partialResult: event["partialResult"])
        case "tool_execution_start":
            guard let id = event["toolCallId"]?.text else { return .unchanged }
            runningTools.insert(id)
        case "tool_execution_end":
            guard let id = event["toolCallId"]?.text else { return .unchanged }
            runningTools.remove(id)
            finishedTools[id] = !(event["isError"]?.bool ?? false)
        case "auto_retry_start":
            let attempt = event["attempt"]?.int ?? 1
            let seconds = Int(((event["delayMs"]?.double ?? 0) / 1000).rounded(.up))
            notice = "Retrying (attempt \(attempt)) in \(seconds)s"
        case "auto_retry_end":
            notice = nil
            if event["success"]?.bool == false { error = event["finalError"]?.text ?? error }
        case "auto_compaction_start":
            notice = "Making room in the conversation"
        case "auto_compaction_end":
            notice = nil
        case "agent_error":
            // The Mac's run is over (agent-chat.ts ends a run on either), whether or not `agent_end` follows.
            error = event["errorMessage"]?.text ?? event["error"]?.text ?? "Something went wrong on your Mac."
            endedInError = true
            setRunning(false)
            return .ended
        case "agent_end":
            // After `agent_error` the run has already ended here, whatever a status check said since.
            let alreadyEnded = endedInError
            endedInError = false
            setRunning(false)
            return alreadyEnded ? .changed : .ended
        default:
            return .unchanged
        }
        return .changed
    }

    private mutating func applyToolOutputUpdate(id: String, partialResult: JSONValue?) -> Outcome {
        guard let partialResult, case .object = partialResult else { return .unchanged }
        let details = partialResult["details"]
        if let delta = details?["outputDelta"]?.string, !delta.isEmpty {
            var current = liveToolOutputs[id] ?? LiveToolOutput()
            let (capped, clipped) = Self.tailCapUTF8(current.text + delta, maxBytes: Self.maxLiveToolOutputBytes)
            current.text = capped
            current.totalBytes += delta.utf8.count
            current.truncated = current.truncated || clipped
            current.deferred = false
            liveToolOutputs[id] = current
            return .changed
        }
        if let cumulative = details?["output"]?.string {
            let (capped, clipped) = Self.tailCapUTF8(cumulative, maxBytes: Self.maxLiveToolOutputBytes)
            liveToolOutputs[id] = LiveToolOutput(
                text: capped,
                totalBytes: max(cumulative.utf8.count, liveToolOutputs[id]?.totalBytes ?? 0),
                truncated: clipped || (liveToolOutputs[id]?.truncated ?? false),
                deferred: false
            )
            return .changed
        }
        if let parts = partialResult["content"]?.array {
            let joined = parts.compactMap { part -> String? in
                part["type"]?.string == "text" ? part["text"]?.string : nil
            }.joined()
            if !joined.isEmpty {
                let (capped, clipped) = Self.tailCapUTF8(joined, maxBytes: Self.maxLiveToolOutputBytes)
                liveToolOutputs[id] = LiveToolOutput(
                    text: capped,
                    totalBytes: max(joined.utf8.count, liveToolOutputs[id]?.totalBytes ?? 0),
                    truncated: clipped || (liveToolOutputs[id]?.truncated ?? false),
                    deferred: false
                )
                return .changed
            }
        }
        if details?["outputDeferred"]?.bool == true {
            var current = liveToolOutputs[id] ?? LiveToolOutput()
            current.deferred = true
            if let total = details?["totalBytes"]?.int { current.totalBytes = max(current.totalBytes, total) }
            if details?["truncated"]?.bool == true { current.truncated = true }
            liveToolOutputs[id] = current
            return .changed
        }
        if let progress = details?["mcpProgress"], case .object = progress {
            let message = progress["message"]?.text
            let count = progress["progress"]?.double
            let total = progress["total"]?.double
            let line: String? = if let message, !message.isEmpty {
                message
            } else if let count, let total, total > 0 {
                "\(Int(((count / total) * 100).rounded()))%"
            } else if let count {
                "Step \(Int(count))"
            } else {
                nil
            }
            if let line {
                var current = liveToolOutputs[id] ?? LiveToolOutput()
                let next = current.text.isEmpty ? line : current.text + "\n" + line
                let (capped, clipped) = Self.tailCapUTF8(next, maxBytes: Self.maxLiveToolOutputBytes)
                current.text = capped
                current.totalBytes = max(current.totalBytes, next.utf8.count)
                current.truncated = current.truncated || clipped
                liveToolOutputs[id] = current
                return .changed
            }
        }
        return .unchanged
    }

    private mutating func applyDelta(_ update: JSONValue?) -> Outcome {
        guard let update, let index = streaming, messages.indices.contains(index) else { return .unchanged }
        let slot = update["contentIndex"]?.int ?? 0
        switch update["type"]?.string {
        case "text_start":
            set(.text(""), at: slot, in: index)
        case "text_delta":
            let delta = update["delta"]?.string ?? ""
            if case .text(var text) = content(at: slot, in: index) {
                // Let go of the transcript's copy first, so the reply grows in place instead of being copied per delta.
                set(.other, at: slot, in: index)
                text += delta
                set(.text(text), at: slot, in: index)
            } else {
                set(.text(delta), at: slot, in: index)
            }
        case "thinking_start":
            set(.thinking(""), at: slot, in: index)
        case "thinking_delta":
            let delta = update["delta"]?.string ?? ""
            if case .thinking(var text) = content(at: slot, in: index) {
                set(.other, at: slot, in: index)
                text += delta
                set(.thinking(text), at: slot, in: index)
            } else {
                set(.thinking(delta), at: slot, in: index)
            }
        case "toolcall_start":
            // Packaged daemons can omit the flattened id/name and carry the provider's original block in `partial`.
            let original = update["partial"]?["content"]?[slot]
            guard let id = update["id"]?.text ?? original?["id"]?.text,
                  let name = update["toolName"]?.text ?? original?["name"]?.text else { return .unchanged }
            set(.toolCall(RemoteToolCall(id: id, name: name, arguments: .object([:]), partialJson: "")), at: slot, in: index)
            argumentScanners[id] = PartialArgumentsScanner()
        case "toolcall_delta":
            guard case .toolCall(var call) = content(at: slot, in: index) else { return .unchanged }
            let delta = update["delta"]?.string ?? ""
            set(.other, at: slot, in: index)
            var partial = call.partialJson ?? ""
            // A call that came in a checkpoint is read from its text once, then piece by piece.
            var scanner = argumentScanners.removeValue(forKey: call.id) ?? PartialArgumentsScanner(partial)
            call.partialJson = nil
            partial += delta
            call.partialJson = partial
            // The last reading stays if the next can't be read, as on the desktop, except while a string grows: that
            // reading shares the string, which would then copy itself on every piece, and what's settled reads instead.
            let kept: JSONValue? = scanner.isGrowingString ? nil : call.arguments
            call.arguments = .null
            scanner.feed(delta)
            call.arguments = scanner.arguments ?? kept ?? scanner.settledArguments ?? .object([:])
            argumentScanners[call.id] = scanner
            set(.toolCall(call), at: slot, in: index)
        case "error":
            messages[index].errorMessage = update["errorMessage"]?.text ?? "The model stopped with an error."
        default:
            return .unchanged
        }
        return .changed
    }

    private func content(at part: Int, in index: Int) -> RemoteMessage.Part? {
        messages[index].parts.indices.contains(part) ? messages[index].parts[part] : nil
    }

    private mutating func set(_ value: RemoteMessage.Part, at part: Int, in index: Int) {
        guard part >= 0, part < 4096 else { return }
        while messages[index].parts.count <= part { messages[index].parts.append(.other) }
        messages[index].parts[part] = value
    }

    private static func eventMessage(from event: JSONValue) -> RemoteMessage? {
        guard var message = event["message"].flatMap(RemoteMessage.init(json:)) else { return nil }
        if message.id == nil {
            message.id = event["messageId"]?.text ?? event["rowId"]?.text ?? event["id"]?.text
        }
        return message
    }

    @discardableResult
    private mutating func upsert(_ message: RemoteMessage) -> Int {
        var message = message
        if message.isToolResult, let id = message.toolCallID {
            finishedTools[id] = !message.isError
            if let index = messages.lastIndex(where: { $0.isToolResult && $0.toolCallID == id }) {
                if message.id == nil { message.id = messages[index].id }
                messages[index] = message
                return index
            }
        } else if let date = message.timestamp, let index = messages.lastIndex(where: { $0.role == message.role && $0.timestamp == date }) {
            // A replayed start carries no content yet; keep what the phone already has until deltas arrive.
            if message.id == nil { message.id = messages[index].id }
            if !(message.parts.isEmpty && !messages[index].parts.isEmpty) || message.isUser {
                messages[index] = message
            } else if messages[index].id == nil, let id = message.id {
                messages[index].id = id
            }
            localPrompts.removeAll { $0 == index }
            return index
        }
        if message.isUser, let slot = localPrompts.firstIndex(where: { messages.indices.contains($0) && messages[$0].text == message.text }) {
            let index = localPrompts.remove(at: slot)
            messages[index] = message
            return index
        }
        messages.append(message)
        return messages.count - 1
    }
}

/// A tool call's arguments read as their JSON arrives, as the desktop's `argumentScanner` (apps/shared/assistant-stream.ts)
/// reads them: the value is built as the pieces come, finished values are kept and the scanner keeps its place, so each
/// delta costs its own length (and a copy of the objects still open), never the whole text again. Stricter than a full
/// parse only in that it stops at the first character no JSON could go on with.
struct PartialArgumentsScanner: Sendable, Equatable {
    private enum Phase: Sendable, Equatable { case start, open, done, broken }
    private enum State: Sendable, Equatable { case key, colon, value, afterValue }
    private struct Frame: Sendable, Equatable {
        var isObject: Bool
        var object: [String: JSONValue] = [:]
        var array: [JSONValue] = []
        var state: State
        var afterComma = false
        var pairs = false
        var key = ""
    }
    /// The string being read, a key's or a value's, and an escape not yet complete.
    private struct Text: Sendable, Equatable {
        var isKey: Bool
        var read = ""
        /// "\\", or "\\u" and its hex digits so far.
        var escape = ""
        /// A `\u` high surrogate waiting for its low half.
        var high: UInt32?
    }

    private var stack: [Frame] = []
    private var phase = Phase.start
    private var root: JSONValue?
    private var text: Text?
    /// A number, `true`, `false` or `null` being read.
    private var literal: String?
    /// How many characters (Unicode scalars) it has read: each once, however many pieces they came in.
    private(set) var scanned = 0

    init(_ text: String = "") { feed(text) }

    /// A value's string is growing: what `arguments` returns shares its text, so holding on to that while feeding makes
    /// the text copy itself on every piece.
    var isGrowingString: Bool { text?.isKey == false }

    /// The arguments so far, as reading the whole text would give them: an open string is closed, a key without its
    /// value left out (a key after its colon is null), what is open is closed; nothing while the first key is being
    /// written, or while a number or literal can't be read yet.
    var arguments: JSONValue? { read(unreadLiteral: false) }

    /// The same, but a number or literal that can't be read yet is left out instead of making the whole unreadable.
    var settledArguments: JSONValue? { read(unreadLiteral: true) }

    mutating func feed(_ piece: String) {
        for scalar in piece.unicodeScalars {
            guard phase != .broken else { return }
            scanned += 1
            if text != nil {
                readString(scalar)
                continue
            }
            if let token = literal {
                if !Self.isSpace(scalar), !Self.ends.contains(scalar) {
                    literal?.unicodeScalars.append(scalar)
                    continue
                }
                literal = nil
                guard let value = Self.literal(token) else {
                    phase = .broken
                    return
                }
                commit(value)
            }
            if !structural(scalar) { phase = .broken }
        }
    }

    private static let ends = Set("{}[]:,\"".unicodeScalars)

    private static func isSpace(_ scalar: Unicode.Scalar) -> Bool {
        scalar == " " || scalar == "\t" || scalar == "\n" || scalar == "\r"
    }

    private static func literal(_ token: String) -> JSONValue? {
        switch token {
        case "true": .bool(true)
        case "false": .bool(false)
        case "null": .null
        default: isNumber(token) ? Double(token).map(JSONValue.number) : nil
        }
    }

    /// JSON's number grammar: `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`.
    private static func isNumber(_ token: String) -> Bool {
        var rest = token.utf8[...]
        func digits() -> Int {
            let count = rest.prefix { $0 >= 0x30 && $0 <= 0x39 }.count
            rest = rest.dropFirst(count)
            return count
        }
        if rest.first == 0x2D { rest = rest.dropFirst() }
        if rest.first == 0x30 { rest = rest.dropFirst() } else if digits() == 0 { return false }
        if rest.first == 0x2E {
            rest = rest.dropFirst()
            if digits() == 0 { return false }
        }
        if rest.first == 0x65 || rest.first == 0x45 {
            rest = rest.dropFirst()
            if rest.first == 0x2B || rest.first == 0x2D { rest = rest.dropFirst() }
            if digits() == 0 { return false }
        }
        return rest.isEmpty
    }

    private var takesValue: Bool { stack.last?.state == .value }

    private mutating func commit(_ value: JSONValue) {
        guard let top = stack.indices.last else {
            root = value
            phase = .done
            return
        }
        if stack[top].isObject {
            stack[top].object[stack[top].key] = value
            stack[top].pairs = true
        } else {
            stack[top].array.append(value)
        }
        stack[top].state = .afterValue
        stack[top].afterComma = false
    }

    /// One character outside a string or a literal; false when no JSON goes on this way.
    private mutating func structural(_ scalar: Unicode.Scalar) -> Bool {
        if Self.isSpace(scalar) { return true }
        switch phase {
        case .done, .broken:
            return false
        case .start:
            guard scalar == "{" else { return false }
            stack.append(Frame(isObject: true, state: .key))
            phase = .open
            return true
        case .open:
            break
        }
        let top = stack.count - 1
        let frame = stack[top]
        switch scalar {
        case "{", "[":
            guard takesValue else { return false }
            stack.append(scalar == "{" ? Frame(isObject: true, state: .key) : Frame(isObject: false, state: .value))
        case "}", "]":
            let closes = scalar == "}"
                ? frame.isObject && (frame.state == .afterValue || (frame.state == .key && !frame.afterComma))
                : !frame.isObject && (frame.state == .afterValue || !frame.afterComma)
            guard closes else { return false }
            stack.removeLast()
            commit(frame.isObject ? .object(frame.object) : .array(frame.array))
        case ":":
            guard frame.isObject, frame.state == .colon else { return false }
            stack[top].state = .value
        case ",":
            guard frame.state == .afterValue else { return false }
            stack[top].state = frame.isObject ? .key : .value
            stack[top].afterComma = true
        case "\"":
            if frame.isObject, frame.state == .key { text = Text(isKey: true) }
            else if takesValue { text = Text(isKey: false) }
            else { return false }
        default:
            guard takesValue else { return false }
            literal = String(scalar)
        }
        return true
    }

    /// One character inside a string. The text grows in place.
    private mutating func readString(_ scalar: Unicode.Scalar) {
        guard let escape = text?.escape else { return }
        if escape == "\\" {
            if scalar == "u" {
                text?.escape = "\\u"
                return
            }
            let escaped: Unicode.Scalar? = switch scalar {
            case "\"", "\\", "/": scalar
            case "b": "\u{8}"
            case "f": "\u{C}"
            case "n": "\n"
            case "r": "\r"
            case "t": "\t"
            default: nil
            }
            guard let escaped else {
                phase = .broken
                return
            }
            text?.escape = ""
            append(escaped)
        } else if !escape.isEmpty {
            guard scalar.properties.isASCIIHexDigit else {
                phase = .broken
                return
            }
            text?.escape.unicodeScalars.append(scalar)
            guard let digits = text?.escape, digits.unicodeScalars.count == 6, let unit = UInt32(digits.dropFirst(2), radix: 16) else { return }
            text?.escape = ""
            appendUnit(unit)
        } else if scalar == "\"" {
            flushHigh()
            guard let finished = text else { return }
            text = nil
            if finished.isKey {
                stack[stack.count - 1].key = finished.read
                stack[stack.count - 1].state = .colon
            } else {
                commit(.string(finished.read))
            }
        } else if scalar == "\\" {
            text?.escape = "\\"
        } else if scalar.value < 0x20 {
            phase = .broken
        } else {
            append(scalar)
        }
    }

    private mutating func append(_ scalar: Unicode.Scalar) {
        flushHigh()
        text?.read.unicodeScalars.append(scalar)
    }

    /// A `\u` escape's UTF-16 unit; a surrogate pair becomes its one character, a half on its own U+FFFD.
    private mutating func appendUnit(_ unit: UInt32) {
        switch unit {
        case 0xD800...0xDBFF:
            flushHigh()
            text?.high = unit
        case 0xDC00...0xDFFF:
            guard let high = text?.high, let joined = Unicode.Scalar(0x10000 + ((high - 0xD800) << 10) + (unit - 0xDC00)) else {
                return append("\u{FFFD}")
            }
            text?.high = nil
            text?.read.unicodeScalars.append(joined)
        default:
            append(Unicode.Scalar(unit) ?? "\u{FFFD}")
        }
    }

    private mutating func flushHigh() {
        guard text?.high != nil else { return }
        text?.high = nil
        text?.read.unicodeScalars.append("\u{FFFD}")
    }

    private func read(unreadLiteral leftOut: Bool) -> JSONValue? {
        if phase == .done { return root }
        guard phase == .open else { return nil }
        // nil: nothing to add at this depth yet.
        var child: JSONValue?
        for depth in stack.indices.reversed() {
            let frame = stack[depth]
            var pending = child
            if depth == stack.count - 1 {
                if let text, !text.isKey {
                    pending = .string(text.read)
                } else if let literal {
                    pending = Self.literal(literal)
                    if pending == nil, !leftOut { return nil }
                } else if frame.isObject, frame.state == .value {
                    pending = .null
                } else if depth == 0, frame.isObject, !frame.pairs, text != nil || frame.state == .colon {
                    // The first key of the arguments, until its value begins, is not yet anything.
                    return nil
                }
            }
            if frame.isObject {
                var value = frame.object
                if let pending { value[frame.key] = pending }
                child = .object(value)
            } else {
                child = .array(pending.map { frame.array + [$0] } ?? frame.array)
            }
        }
        return child
    }
}

/// The arguments a whole streaming text reads as so far.
func partialArguments(_ json: String) -> JSONValue? {
    PartialArgumentsScanner(json).arguments
}

/// A chat as the phone draws it: the person's messages, and the Mac's replies with their steps.
public struct RemoteChatItem: Sendable, Equatable, Identifiable {
    public struct Step: Sendable, Equatable, Identifiable {
        public enum State: Sendable, Equatable { case running, ok, failed }
        public var id: String
        public var tool: String
        public var summary: String
        public var state: State
        /// What the model said between tools.
        public var isNote: Bool
        /// A command or path worth showing in full when tapped.
        public var detail: String?
        /// Set when the step started a sub-agent.
        public var subagent: Subagent?
        /// A configured MCP server supplied a result for the person to open.
        public var mcpApp: RemoteMcpAppReceipt?
        /// Live stdout/stderr or final output captured for this step.
        public var output: String? = nil
        public var outputTotalBytes: Int? = nil
        public var outputTruncated: Bool = false
        /// True when the Mac deferred large output to `subscribe_output` / `commandOutput`.
        public var outputDeferred: Bool = false
    }

    /// A sub-agent a step started (vendor's `subagent` tool with `action: spawn`, or a coding CLI's own agent that the
    /// Mac reports the same way), as apps/agent-extension/src/chat/view/subagents.ts reads it.
    public struct Subagent: Sendable, Equatable {
        public var description: String
        /// The sub-agent's own chat on the Mac, once its result names it. A CLI's agent has none.
        public var sessionID: String?
        public var model: RemoteModelSelection?
        public var startedAt: Date?
        public var endedAt: Date?
        public var latestAction: String?
        public var steps: Int?
        public var interrupted: Bool

        public init(description: String, sessionID: String? = nil, model: RemoteModelSelection? = nil, startedAt: Date? = nil,
                    endedAt: Date? = nil, latestAction: String? = nil, steps: Int? = nil, interrupted: Bool = false) {
            self.description = description
            self.sessionID = sessionID
            self.model = model
            self.startedAt = startedAt
            self.endedAt = endedAt
            self.latestAction = latestAction
            self.steps = steps
            self.interrupted = interrupted
        }

        static func of(_ call: RemoteToolCall, details: JSONValue?, child: RemoteSession?) -> Subagent? {
            guard call.name == "subagent", call.arguments["action"]?.string == "spawn" else { return nil }
            let agent = details?["cliAgent"]
            func date(_ value: JSONValue?) -> Date? {
                value?.double.map { Date(timeIntervalSince1970: $0 > 1e11 ? $0 / 1000 : $0) } ?? value?.date
            }
            return Subagent(description: call.arguments["description"]?.text ?? "Sub-agent",
                            sessionID: details?["taskId"]?.string ?? child?.id,
                            model: child?.model ?? RemoteModelSelection(json: agent?["model"]) ?? RemoteModelSelection(json: call.arguments["model"]),
                            startedAt: child?.latestRunAt ?? date(agent?["startedAt"]), endedAt: date(agent?["endedAt"]),
                            latestAction: agent?["latestAction"]?.text, steps: agent?["steps"]?.int,
                            interrupted: agent?["interrupted"]?.bool ?? false)
        }
    }

    public enum Role: Sendable, Equatable { case user, reply }

    public var id: String
    public var role: Role
    public var text: String
    /// What the answer's `[n]` chips stand for.
    public var sources: [RemoteCitations.Source] = []
    public var steps: [Step] = []
    public var error: String?
    public var isStreaming = false
    public var isThinking = false
    public var imageCount = 0
    /// The files sent with a user message.
    public var attachments: [RemoteAttachment] = []
    public var generatedImages: [RemoteGeneratedImage] = []

    mutating func appendImages(_ images: [RemoteGeneratedImage]) {
        guard !images.isEmpty else { return }
        var seen = Set(generatedImages.map(\.id))
        for image in images where seen.insert(image.id).inserted { generatedImages.append(image) }
    }

    public var date: Date?
    /// The Mac's durable transcript row ID for this message (nil for optimistic/synthetic rows), used by `chats.fork`
    /// and `chats.rewind`. For a multi-step reply, carries the last assistant message's row ID.
    public var messageID: String? = nil
    /// Opt-in Verify-on-Stop evidence ledger recorded at the end of this reply turn.
    public var verifyEvidence: RemoteVerifyEvidence? = nil
    /// Live or final TTFT, tok/s, and per-turn cost telemetry.
    public var telemetry: RemoteLiveTelemetry? = nil
}

public extension RemoteTranscript {
    /// Tools whose stdout/stderr stream through `CommandOutputHub` or carry command output worth expanding.
    static func isCommandOutputTool(_ toolName: String) -> Bool {
        let lower = toolName.lowercased()
        return lower == "bash" || lower == "bg_start" || lower == "bash_interact" || lower == "shell"
            || lower == "command_execution" || lower == "exec" || lower == "terminal" || lower == "run_command"
            || lower.contains("bash") || lower.contains("shell") || lower.contains("exec")
            || lower.contains("terminal") || lower.contains("command")
    }

    /// Groups everything between two user messages into one reply: tool calls become steps, words said
    /// between them become notes, and what the model said last is the answer.
    func items(live: Bool? = nil, finalAnswer: RemoteMessage? = nil, childrenByCallID: [String: RemoteSession] = [:]) -> [RemoteChatItem] {
        let live = live ?? isRunning
        let finalIndex = finalAnswer.flatMap { messages.lastIndex(of: $0) }
        var items: [RemoteChatItem] = []
        var reply: RemoteChatItem?
        var results: [String: Bool] = finishedTools
        var details: [String: JSONValue] = [:]
        var resultTexts: [String: String] = [:]
        var known: [String: RemoteCitations.Known] = [:]

        for message in messages where message.isToolResult {
            if let id = message.toolCallID {
                results[id] = !message.isError
                if let found = message.details { details[id] = found }
                let text = message.text
                if !text.isEmpty { resultTexts[id] = text }
            }
            known.merge(RemoteCitations.sources(of: message)) { first, _ in first }
        }

        let committedCalls = Set(messages.flatMap { message in message.isAssistant ? message.toolCalls.map(\.id) : [] })
        var projectedCalls = cliAgents.filter { !committedCalls.contains($0.key) }
            .sorted { left, right in
                let a = left.value.activity.startedAt?.timeIntervalSince1970 ?? 0
                let b = right.value.activity.startedAt?.timeIntervalSince1970 ?? 0
                return a == b ? left.key < right.key : a < b
            }
            .map { RemoteToolCall(id: $0.key, name: "subagent", arguments: $0.value.arguments) }

        func liveDetails(for id: String) -> JSONValue? {
            if let liveAgent = cliAgents[id] {
                var object: [String: JSONValue] = ["cliAgent": liveAgent.activity.json]
                if let taskID = liveAgent.activity.taskID ?? details[id]?["taskId"]?.text {
                    object["taskId"] = .string(taskID)
                }
                return .object(object)
            }
            return details[id]
        }

        func appendToolStep(_ call: RemoteToolCall) {
            guard reply != nil else { return }
            let state: RemoteChatItem.Step.State = results[call.id].map { $0 ? .ok : .failed } ?? (live ? .running : .ok)
            let resultDetails = liveDetails(for: call.id)
            let liveOutput = liveToolOutputs[call.id]
            let isCommandTool = Self.isCommandOutputTool(call.name)
            let resolvedOutput: String?
            let resolvedBytes: Int?
            let resolvedTruncated: Bool
            if state != .running, isCommandTool, let finalText = resultTexts[call.id], !finalText.isEmpty {
                let (capped, clipped) = Self.tailCapUTF8(finalText, maxBytes: 64 * 1024)
                resolvedOutput = capped
                resolvedBytes = finalText.utf8.count
                resolvedTruncated = clipped
            } else if let liveOutput, !liveOutput.text.isEmpty {
                resolvedOutput = liveOutput.text
                resolvedBytes = liveOutput.totalBytes
                resolvedTruncated = liveOutput.truncated
            } else if isCommandTool, let finalText = resultTexts[call.id], !finalText.isEmpty {
                let (capped, clipped) = Self.tailCapUTF8(finalText, maxBytes: 64 * 1024)
                resolvedOutput = capped
                resolvedBytes = finalText.utf8.count
                resolvedTruncated = clipped
            } else {
                resolvedOutput = nil
                resolvedBytes = liveOutput.map(\.totalBytes)
                resolvedTruncated = liveOutput?.truncated ?? false
            }
            reply!.steps.append(.init(id: call.id, tool: call.name, summary: RemoteToolLabel.summary(for: call, running: state == .running),
                                      state: state, isNote: false, detail: RemoteToolLabel.detail(for: call),
                                      subagent: RemoteChatItem.Subagent.of(call, details: resultDetails, child: childrenByCallID[call.id]),
                                      mcpApp: state == .ok ? RemoteMcpAppReceipt(id: call.id, details: resultDetails) : nil,
                                      output: resolvedOutput, outputTotalBytes: resolvedBytes,
                                      outputTruncated: resolvedTruncated, outputDeferred: liveOutput?.deferred ?? false))
        }

        func close(streaming: Bool = false) {
            guard var current = reply else { return }
            let hasFinalAnswer = !current.text.isEmpty
            while !hasFinalAnswer, let last = current.steps.last, last.isNote {
                current.steps.removeLast()
                current.text = current.text.isEmpty ? last.summary : last.summary + "\n\n" + current.text
            }
            if !streaming { current.appendImages(RemoteGeneratedImage.markdown(current.text)) }
            (current.text, current.sources) = RemoteCitations.numbered(current.text, known: known, streaming: streaming)
            items.append(current)
            reply = nil
        }

        let lastAssistant = messages.lastIndex(where: \.isAssistant)
        for (index, message) in messages.enumerated() {
            if message.isUser {
                close()
                let images = message.parts.filter { if case .image = $0 { true } else { false } }.count
                // The chat socket stores a message's files on it; the desktop's composer leaves them on the entry before it.
                let before = index > 0 && messages[index - 1].isAttachmentsEntry ? messages[index - 1].attachments : []
                let attachments = message.attachments.isEmpty ? before : message.attachments
                guard !message.text.isEmpty || images > 0 || !attachments.isEmpty else { continue }
                items.append(RemoteChatItem(id: "u\(index)", role: .user, text: message.text, imageCount: images, attachments: attachments, date: message.timestamp, messageID: message.id))
            } else if message.isAssistant {
                if reply == nil {
                    reply = RemoteChatItem(id: "r\(index)", role: .reply, text: "", date: message.timestamp, messageID: message.id)
                } else if let id = message.id {
                    reply!.messageID = id
                }
                reply!.appendImages(message.generatedImages)
                if index == lastAssistant {
                    for call in projectedCalls { appendToolStep(call) }
                    projectedCalls = []
                }
                for part in message.parts {
                    switch part {
                    case .text(let text):
                        let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !said.isEmpty else { continue }
                        if index == finalIndex || message.stopReason == "stop" {
                            reply!.text += reply!.text.isEmpty ? said : "\n\n" + said
                        } else if let last = reply!.steps.last, last.isNote, last.id == "n\(index)" {
                            reply!.steps[reply!.steps.count - 1].summary += "\n\n" + said
                        } else {
                            reply!.steps.append(.init(id: "n\(index)", tool: "note", summary: said, state: .ok, isNote: true))
                        }
                    case .toolCall(let call):
                        appendToolStep(call)
                    case .thinking, .image, .other:
                        continue
                    }
                }
                if let error = message.errorMessage { reply!.error = error }
                if let telemetry = message.telemetry { reply!.telemetry = telemetry }
            } else if message.isToolResult {
                let images = message.generatedImages
                guard !images.isEmpty else { continue }
                if reply == nil { reply = RemoteChatItem(id: "r\(index)", role: .reply, text: "", date: message.timestamp) }
                reply!.appendImages(images)
            } else if message.isVerifyEvidence, let evidence = message.verifyEvidence {
                if reply != nil {
                    reply!.verifyEvidence = evidence
                } else if let lastIndex = items.lastIndex(where: { $0.role == .reply }) {
                    items[lastIndex].verifyEvidence = evidence
                } else {
                    reply = RemoteChatItem(id: "r\(index)", role: .reply, text: "", date: message.timestamp, verifyEvidence: evidence)
                }
            }
        }
        if !projectedCalls.isEmpty {
            if reply == nil { reply = RemoteChatItem(id: "r\(messages.count)", role: .reply, text: "") }
            for call in projectedCalls { appendToolStep(call) }
            projectedCalls = []
        }
        if live, reply == nil, let last = messages.last, last.isUser {
            reply = RemoteChatItem(id: "r\(messages.count)", role: .reply, text: "")
        }
        close(streaming: live)
        if let index = items.indices.last, items[index].role == .reply {
            if live {
                items[index].isStreaming = true
                let lastMessage = messages.last
                items[index].isThinking = lastMessage?.isAssistant == true && lastMessage?.parts.last.map { if case .thinking = $0 { true } else { false } } == true
                if let liveTelemetry { items[index].telemetry = liveTelemetry }
            }
            if let error, items[index].error == nil { items[index].error = error }
        } else if let error, !live {
            items.append(RemoteChatItem(id: "e\(messages.count)", role: .reply, text: "", error: error))
        }
        return items
    }
}

/// A few words for a tool call, in the past tense once it's done.
public enum RemoteToolLabel {
    public static func summary(for call: RemoteToolCall, running: Bool) -> String {
        let name = call.name.lowercased()
        let args = call.arguments
        let path = args["file_path"]?.text ?? args["path"]?.text ?? args["filePath"]?.text ?? args["notebook_path"]?.text ?? args["file"]?.text
        let file = path.map { URL(fileURLWithPath: $0).lastPathComponent }
        let command = args["command"]?.text ?? args["cmd"]?.text
        let url = args["url"]?.text.flatMap(URL.init(string:))
        let query = args["query"]?.text ?? args["pattern"]?.text ?? args["q"]?.text
        func say(_ doing: String, _ done: String, _ object: String? = nil) -> String {
            [running ? doing : done, object].compactMap { $0 }.joined(separator: " ")
        }

        switch name {
        // A notice the Mac adds to a CLI's turn, like "Aux left out an image" (provider-cli/rpc.mjs `noticeEvents`).
        case "notification": return args["title"]?.text ?? "Notice from Aux"
        case "request_secret":
            let target = args["label"]?.text ?? args["name"]?.text
            return say("Requesting", "Requested", target ?? "a secret")
        case "browser_open": return say("Opening", "Opened", url.flatMap(site(of:)) ?? "a page")
        case "browser_act":
            let actions = browserActions(args)
            let alongsideCount = (args["alongside"]?.array ?? []).reduce(0) { $0 + browserActions($1).count }
            if let lead = actions.first(where: { $0["type"]?.string != "wait" }) ?? actions.first,
               let label = browserAction(lead, running: running) {
                let total = actions.count + alongsideCount
                return total > 1 ? "\(label) +\(total - 1)" : label
            }
            if let replay = args["replay"], !replay.isNull { return say("Replaying a playbook", "Replayed a playbook") }
            if let signIn = args["signIn"], !signIn.isNull { return say("Answering a sign-in prompt", "Answered a sign-in prompt") }
            if let dialog = args["dialog"], !dialog.isNull { return say("Answering a page dialog", "Answered a page dialog") }
            if let clipboard = args["clipboard"], !clipboard.isNull { return say("Setting the page clipboard", "Set the page clipboard") }
            if let viewport = args["viewport"], !viewport.isNull { return say("Resizing the page", "Resized the page") }
            return say("Working on the page", "Worked on the page")
        case "simulator":
            let target = args["label"]?.text ?? args["identifier"]?.text
            switch args["action"]?.string {
            case "list": return say("Finding simulators", "Found simulators")
            case "boot": return say("Starting the simulator", "Started the simulator")
            case "observe": return say("Viewing the simulator", "Viewed the simulator")
            case "inspect": return say("Reading the simulator screen", "Read the simulator screen")
            case "launch": return say("Opening", "Opened", args["bundleId"]?.text ?? "an app in the simulator")
            case "tap": return say("Tapping", "Tapped", target.map { quoted($0, limit: 40) } ?? "the simulator")
            case "swipe": return say("Swiping in the simulator", "Swiped in the simulator")
            case "type": return say("Typing in the simulator", "Typed in the simulator")
            case "home": return say("Going to the simulator’s Home Screen", "Went to the simulator’s Home Screen")
            case "rotate": return say("Rotating the simulator", "Rotated the simulator", args["direction"]?.text)
            case "key": return say("Pressing", "Pressed", args["key"]?.text ?? "a key in the simulator")
            default: return say("Using the simulator", "Used the simulator")
            }
        case "pull_request", "issue":
            let action = args["action"]?.string
            let number = args["number"]?.int.map(String.init) ?? args["number"]?.text
            let subject = if name == "pull_request" { number.map { "PR #\($0)" } ?? "a pull request" }
                          else { number.map { "issue #\($0)" } ?? "an issue" }
            switch action {
            case "read", "logs", "readReview", "reviewDiff", "reviewActivity": return say("Reading", "Read", subject)
            case "watch": return say("Watching", "Watched", subject)
            case "unwatch": return say("Stopping alerts for", "Stopped alerts for", subject)
            case "rerun": return say("Rerunning checks for", "Reran checks for", subject)
            case "merge": return say("Merging", "Merged", subject)
            case "push": return say("Pushing changes for", "Pushed changes for", subject)
            case "comment", "replyThread": return say("Commenting on", "Commented on", subject)
            case "create": return say("Opening", "Opened", subject)
            case "list": return say("Finding issues", "Found issues", query.map { "matching " + quoted($0, limit: 40) })
            case "link": return say("Linking", "Linked", subject)
            case "unlink": return say("Unlinking", "Unlinked", subject)
            case "edit": return say("Editing", "Edited", subject)
            case "close": return say("Closing", "Closed", subject)
            case "reopen": return say("Reopening", "Reopened", subject)
            default: return say("Working on", "Worked on", subject)
            }
        case "bg_start": return say("Starting a background command", "Started a background command", command.map { firstLine($0, limit: 40) })
        case "bg_monitor": return say("Watching a background command", "Watched a background command")
        case "bg_status", "bg_list": return say("Checking background commands", "Checked background commands")
        case "bg_kill": return say("Stopping a background command", "Stopped a background command")
        case "routine_update": return say("Updating the routine", "Updated the routine")
        case "automation_create": return say("Scheduling a routine", "Scheduled a routine")
        case "automation_delete": return say("Deleting a routine", "Deleted a routine")
        case "automation_list": return say("Listing routines", "Listed routines")
        case "workflow": return say("Running a workflow", "Ran a workflow", args["name"]?.text)
        case "start_coder": return say("Starting a coding agent", "Started a coding agent")
        case "generate_image": return say("Generating an image", "Generated an image")
        case "history_search", "browsing_history_search":
            let queries = searchQueries(args)
            guard let searched = queries.first else { return say("Searching history", "Searched history") }
            let more = queries.count > 1 ? " +\(queries.count - 1)" : ""
            return say("Searching history for", "Searched history for", quoted(searched, limit: 40) + more)
        case "history_read": return say("Reading history", "Read history")
        case "memory_search":
            let queries = searchQueries(args)
            guard let searched = queries.first else { return say("Searching memory", "Searched memory") }
            let more = queries.count > 1 ? " +\(queries.count - 1)" : ""
            return say("Searching memory for", "Searched memory for", quoted(searched, limit: 40) + more)
        case "memory_read": return say("Reading memory", "Read memory")
        case "aux_settings":
            let target = args["key"]?.text ?? args["procedure"]?.text ?? args["section"]?.text
            switch args["action"]?.string {
            case "list", "get", "describe": return say("Reading", "Read", target ?? "settings")
            case "set": return say("Changing", "Changed", target ?? "settings")
            default: return say("Updating", "Updated", target ?? "settings")
            }
        default: break
        }
        if let command, name.contains("bash") || name.contains("shell") || name.contains("exec") || name.contains("terminal") || name.contains("command") {
            return say("Running", "Ran", firstLine(command, limit: 64))
        }
        if name == "subagent_wait" { return say("Waiting for sub-agents", "Waited for sub-agents") }
        if name == "message_agent" { return say("Messaging a sub-agent", "Messaged a sub-agent") }
        if name == "subagent" {
            // A spawn is drawn as its own sub-agent row; the rest look after the ones running.
            switch args["action"]?.string {
            case "resume": return say("Giving a sub-agent more to do", "Gave a sub-agent more to do")
            case "status": return say("Checking on a sub-agent", "Checked on a sub-agent")
            case "cancel": return say("Stopping a sub-agent", "Stopped a sub-agent")
            case "list_models": return say("Choosing a model", "Chose a model")
            case "request_approval", "answer", "request_answer": return say("Answering a sub-agent", "Answered a sub-agent")
            default: return say("Starting a sub-agent", "Started a sub-agent", args["description"]?.text.map { "“\(firstLine($0, limit: 40))”" })
            }
        }
        // Aux's own browser and Mac tools, in the words the desktop uses.
        switch name {
        case "browser_observe":
            if let find = args["find"]?.text { return say("Looking for", "Looked for", quoted(find, limit: 40)) }
            if args["clipboard"]?.bool == true { return say("Reading the page clipboard", "Read the page clipboard") }
            return say("Reading the page", "Read the page")
        case "browser_look": return say("Looking at the page", "Looked at the page")
        case "repl": return say("Working on the page", "Worked on the page")
        case "browser_close": return say("Closing the tab", "Closed the tab")
        case "webfetch":
            return say("Reading", "Read", url.flatMap(site(of:)) ?? "a page")
        case "mac_open":
            let app = args["app"]?.text.map(appName(of:))
            switch args["op"]?.string {
            case "quit": return say("Quitting", "Quit", app ?? "an app")
            case "forceQuit": return say("Force quitting", "Force quit", app ?? "an app")
            case "hide": return say("Hiding", "Hid", app ?? "an app")
            case "unhide": return say("Showing", "Showed", app ?? "an app")
            case "activate": return say("Bringing", "Brought", (app ?? "an app") + " to the front")
            default: return say("Opening", "Opened", app ?? "an app")
            }
        case "mac_observe":
            if let surface = args["system"]?.string.flatMap(macSystemSurface) { return say("Checking", "Checked", surface) }
            if let find = args["find"]?.text { return say("Searching your Mac for", "Searched your Mac for", quoted(find, limit: 40)) }
            if args["menu"]?.bool == true { return say("Reading app menus", "Read app menus") }
            if let table = args["table"], !table.isNull { return say("Reading a table on your Mac", "Read a table on your Mac") }
            if args["recognize"]?.bool == true { return say("Reading text on your Mac", "Read text on your Mac") }
            return say("Looking at your Mac", "Looked at your Mac")
        case "mac_look": return say("Looking at your Mac", "Looked at your Mac")
        case "mac_windows": return say("Checking your Mac’s windows", "Checked your Mac’s windows")
        case "mac_act":
            if let replay = args["replay"], !replay.isNull { return say("Replaying a playbook", "Replayed a playbook") }
            if let menu = macMenuPath(args["menu"]) { return say("Choosing", "Chose", quoted(menu, limit: 40)) }
            if let target = args["name"]?.text { return say("Acting on", "Acted on", quoted(target, limit: 40)) }
            if let steps = args["steps"]?.array, let first = steps.first {
                let more = steps.count > 1 ? " +\(steps.count - 1)" : ""
                if let menu = macMenuPath(first["menu"]) { return say("Choosing", "Chose", quoted(menu, limit: 40) + more) }
                if let target = first["name"]?.text { return say("Acting on", "Acted on", quoted(target, limit: 40) + more) }
            }
            return say("Working on your Mac", "Worked on your Mac")
        case "mac_pointer":
            if args["kind"]?.string == "draw" { return say("Drawing on your Mac", "Drew on your Mac") }
            return say("Working on your Mac", "Worked on your Mac")
        case "mac_keys":
            let hasKeys = !(args["keys"]?.array?.compactMap(\.text).isEmpty ?? true)
            if args["text"]?.text == nil, !hasKeys, let op = args["clipboard"]?["op"]?.string {
                switch op {
                case "read": return say("Reading the clipboard", "Read the clipboard")
                case "clear": return say("Clearing the clipboard", "Cleared the clipboard")
                case "write": return say("Copying to the clipboard", "Copied to the clipboard")
                default: break
                }
            }
            if let keys = args["keys"]?.array?.compactMap(\.text), let first = keys.first {
                return say("Pressing", "Pressed", first + (keys.count > 1 ? " +\(keys.count - 1)" : ""))
            }
            if args["text"]?.text != nil { return say("Typing on your Mac", "Typed on your Mac") }
            return say("Working on your Mac", "Worked on your Mac")
        case "mac_script":
            if let shortcut = args["shortcut"]?.text { return say("Running shortcut", "Ran shortcut", quoted(shortcut, limit: 40)) }
            if let dict = args["dictionary"]?.text { return say("Reading", "Read", "\(appName(of: dict)) scripting commands") }
            if let target = args["open"]?.text {
                let targetName = URL(string: target).flatMap(site(of:)) ?? URL(fileURLWithPath: target).lastPathComponent
                return say("Opening", "Opened", targetName)
            }
            return say("Running a Mac script", "Ran a Mac script")
        case "computer_handoff": return say("Handing your Mac to you", "Handed your Mac to you")
        case "get_time": return say("Checking the time", "Checked the time")
        default: break
        }
        if name.contains("todo") || name.contains("plan") { return "Updated the plan" }
        if isWebSearch(name) {
            let queries = searchQueries(args)
            guard let searched = queries.first else { return say("Searching the web", "Searched the web") }
            let more = queries.count > 1 ? " +\(queries.count - 1)" : ""
            return say("Searching the web for", "Searched the web for", quoted(searched, limit: 48) + more)
        }
        if let file, name.contains("edit") || name.contains("patch") || name.contains("replace") || name.contains("multiedit") {
            return say("Editing", "Edited", file)
        }
        if let file, name.contains("write") || name.contains("create") { return say("Writing", "Wrote", file) }
        if let file, name.contains("read") || name == "view" || name.contains("open_file") { return say("Reading", "Read", file) }
        if name.contains("grep") || name.contains("search") || name.contains("find") {
            return say("Searching for", "Searched for", query.map { "“\(firstLine($0, limit: 40))”" } ?? "files")
        }
        if name.contains("glob") || name == "ls" || name.contains("list") { return say("Looking through", "Looked through", file ?? "files") }
        if let url, let site = site(of: url) {
            return say("Opening", "Opened", site)
        }
        if name.contains("task") || name.contains("agent") || name.contains("delegate") {
            return say("Handing off", "Handed off", args["description"]?.text.map { "“\(firstLine($0, limit: 40))”" })
        }
        let words = call.name
            .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
            .replacingOccurrences(of: "[_.:-]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        let label = words.prefix(1).uppercased() + words.dropFirst().lowercased()
        return label.isEmpty ? "Used a tool" : label
    }

    public static func detail(for call: RemoteToolCall) -> String? {
        let name = call.name.lowercased()
        let args = call.arguments
        if isWebSearch(name) || name == "history_search" || name == "browsing_history_search" || name == "memory_search" {
            let queries = searchQueries(args)
            return queries.isEmpty ? nil : queries.joined(separator: "\n")
        }
        if name == "browser_act" {
            let primary = browserActions(args)
            let alongside = (args["alongside"]?.array ?? []).flatMap(browserActions)
            let actions = (primary + alongside).compactMap { browserAction($0, running: false) }
            return actions.isEmpty ? nil : actions.joined(separator: "\n")
        }
        if name == "browser_observe" || name == "mac_observe" { return args["find"]?.text }
        if name == "mac_act" { return macMenuPath(args["menu"]) ?? args["name"]?.text }
        if name == "mac_script" { return args["shortcut"]?.text ?? args["dictionary"]?.text ?? args["open"]?.text ?? args["script"]?.text }
        if name == "notification" { return args["message"]?.text }
        if name == "simulator" {
            let details = ["label", "identifier", "bundleId", "text", "key", "direction", "deviceId"].compactMap { args[$0]?.text }
            return details.isEmpty ? nil : details.joined(separator: "\n")
        }
        return args["command"]?.text ?? args["cmd"]?.text ?? args["file_path"]?.text ?? args["path"]?.text ?? args["url"]?.text
    }

    private static func appName(of raw: String) -> String {
        URL(fileURLWithPath: raw).deletingPathExtension().lastPathComponent
    }

    private static func macSystemSurface(_ key: String) -> String? {
        switch key {
        case "dock": "the Dock"
        case "menuExtras": "menu bar extras"
        case "controlCenter": "Control Center"
        case "notificationCenter": "Notification Center"
        case "spotlight": "Spotlight"
        case "appleMenu": "the Apple menu"
        default: nil
        }
    }

    private static func macMenuPath(_ value: JSONValue?) -> String? {
        if let text = value?.text { return text }
        let parts = (value?.array ?? []).compactMap(\.text)
        return parts.isEmpty ? nil : parts.joined(separator: " > ")
    }

    private static func site(of url: URL) -> String? {
        url.host().map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 }
    }

    private static func quoted(_ text: String, limit: Int) -> String {
        "“\(firstLine(text, limit: limit))”"
    }

    private static func isWebSearch(_ name: String) -> Bool {
        name.contains("web_search") || name.contains("websearch") || name == "search_web"
    }

    private static func searchQueries(_ args: JSONValue) -> [String] {
        let searches = (args["search_queries"]?.array ?? args["queries"]?.array ?? []).compactMap(\.text)
        if !searches.isEmpty { return searches }
        if let query = args["query"]?.text ?? args["pattern"]?.text ?? args["q"]?.text ?? args["objective"]?.text { return [query] }
        return []
    }

    private static func browserActions(_ args: JSONValue) -> [JSONValue] {
        (args["actions"]?.array ?? []).filter { $0["type"]?.text != nil }
    }

    private static func browserAction(_ action: JSONValue, running: Bool) -> String? {
        let words: (String, String, String?)
        switch action["type"]?.string {
        case "click":
            let target = action["target"]?["name"]?.text.map { quoted($0, limit: 40) } ?? "the page"
            if action["button"]?.string == "right" {
                words = ("Right-clicking on", "Right-clicked on", target)
            } else if action["count"]?.int == 2 {
                words = ("Double-clicking on", "Double-clicked on", target)
            } else {
                words = ("Clicking on", "Clicked on", target)
            }
        case "hover": words = ("Hovering over", "Hovered over", action["target"]?["name"]?.text.map { quoted($0, limit: 40) } ?? "the page")
        case "type": words = ("Typing", "Typed", action["text"]?.text.map { quoted($0, limit: 40) })
        case "select": words = ("Choosing", "Chose", action["value"]?.text.map { quoted($0, limit: 40) })
        case "scroll": words = ("Scrolling the page", "Scrolled the page", nil)
        case "key": words = ("Pressing", "Pressed", action["key"]?.text)
        case "upload":
            let files = (action["files"]?.array ?? []).compactMap(\.text).map { URL(fileURLWithPath: $0).lastPathComponent }
            let target = files.first.map { files.count > 1 ? "\($0) +\(files.count - 1)" : $0 } ?? "files"
            words = ("Uploading", "Uploaded", target)
        case "navigate": words = ("Going to", "Went to", action["url"]?.text.flatMap(URL.init(string:)).flatMap(site(of:)) ?? "a page")
        case "back": words = ("Going back", "Went back", nil)
        case "forward": words = ("Going forward", "Went forward", nil)
        case "drag": words = ("Dragging on the page", "Dragged on the page", nil)
        case "wait": words = ("Waiting for the page", "Waited for the page", nil)
        default: return nil
        }
        return [running ? words.0 : words.1, words.2].compactMap { $0 }.joined(separator: " ")
    }

    static func firstLine(_ text: String, limit: Int) -> String {
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
        return line.count > limit ? String(line.prefix(limit - 1)) + "…" : line
    }
}
