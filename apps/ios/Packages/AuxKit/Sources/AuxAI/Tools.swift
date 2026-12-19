import Foundation

/// A JSON value that can cross actors: tool schemas, tool arguments, request bodies.
public enum JSONValue: Sendable, Hashable, Codable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
        else { self = .object(try container.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    /// Parses JSON text; nil when it isn't valid JSON.
    public static func parse(_ text: String) -> JSONValue? {
        try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
    }

    public subscript(key: String) -> JSONValue? {
        if case .object(let object) = self { return object[key] }
        return nil
    }

    public var string: String? {
        switch self {
        case .string(let value): value
        case .number(let value): value.rounded() == value && abs(value) < 9e15 ? String(Int(value)) : String(value)
        default: nil
        }
    }

    public var bool: Bool? {
        switch self {
        case .bool(let value): value
        case .string(let value): ["true", "yes", "1"].contains(value.lowercased())
        default: nil
        }
    }

    public var int: Int? {
        switch self {
        // A number a model sends may be fractional, huge or not finite; only an exact one in range is an Int.
        case .number(let value): Int(exactly: value.rounded(.towardZero))
        case .string(let value): Int(value)
        default: nil
        }
    }

    /// The value as Foundation objects, for JSONSerialization.
    var foundation: Any {
        switch self {
        case .null: NSNull()
        case .bool(let value): value
        case .number(let value): value
        case .string(let value): value
        case .array(let value): value.map(\.foundation)
        case .object(let value): value.mapValues(\.foundation)
        }
    }

    /// A JSON Schema object with the given properties.
    public static func schema(_ properties: [String: JSONValue], required: [String] = []) -> JSONValue {
        .object([
            "type": .string("object"),
            "properties": .object(properties),
            "required": .array(required.map(JSONValue.string)),
        ])
    }

    public static func property(_ type: String, _ description: String) -> JSONValue {
        .object(["type": .string(type), "description": .string(description)])
    }
}

/// A function the model may call.
public struct AITool: Sendable, Hashable {
    public var name: String
    public var description: String
    public var parameters: JSONValue

    public init(name: String, description: String, parameters: JSONValue = .schema([:])) {
        self.name = name
        self.description = description
        self.parameters = parameters
    }
}

/// One call the model made, with its arguments as the JSON text it sent.
public struct AIToolCall: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var arguments: String
    /// How many calls the model queued after this one in the same step. Tools that report the
    /// page's state can skip it until the last one.
    public var laterInStep = 0

    public init(id: String, name: String, arguments: String) {
        self.id = id
        self.name = name
        self.arguments = arguments
    }

    private enum CodingKeys: String, CodingKey { case id, name, arguments }

    public var input: JSONValue {
        let trimmed = arguments.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? .object([:]) : (JSONValue.parse(trimmed) ?? .object([:]))
    }
}

/// What a tool returns: `content` goes back to the model, `summary` is the one line people see.
public struct AIToolOutput: Sendable, Hashable {
    public var content: String
    public var summary: String
    public var ok: Bool
    /// Outputs that share a key describe the same changing thing, such as the state of a page.
    /// Only the newest is sent in full; older ones shrink to their summary to save context.
    public var stateKey: String?
    /// A delta describes changes since the earlier states with its key, so it keeps them in full
    /// until the next full state replaces them all.
    public var isDelta = false
    /// A JPEG screenshot to show the model. The newest two stay in the conversation; older
    /// ones retire only when the context they save outweighs rewriting the cached prefix.
    public var image: Data?

    public init(content: String, summary: String, ok: Bool = true, stateKey: String? = nil, isDelta: Bool = false, image: Data? = nil) {
        self.content = content
        self.summary = summary
        self.ok = ok
        self.stateKey = stateKey
        self.isDelta = isDelta
        self.image = image
    }

    public static func failure(_ message: String) -> AIToolOutput {
        AIToolOutput(content: "Error: \(message)", summary: message, ok: false)
    }
}

/// Preserved reasoning block from an assistant turn (Anthropic extended thinking / redacted thinking) so multi-step
/// tool loops can replay thinking signatures without breaking provider validation.
public struct AIThinkingBlock: Codable, Sendable, Hashable {
    public var thinking: String?
    public var signature: String?
    public var redactedData: String?

    public init(thinking: String? = nil, signature: String? = nil, redactedData: String? = nil) {
        self.thinking = thinking
        self.signature = signature
        self.redactedData = redactedData
    }
}

/// One turn of a conversation that can include tool use.
public enum AITurn: Sendable, Hashable {
    case user(String)
    case assistant(String, calls: [AIToolCall] = [], thinking: [AIThinkingBlock] = [])
    case tool(callID: String, name: String, content: String)
    /// A JPEG shown to the model, right after the tool results it belongs to.
    case image(Data)
}

extension AITurn: Codable {
    private enum Kind: String, Codable { case user, assistant, tool, image }
    private enum CodingKeys: String, CodingKey { case kind, text, calls, thinking, callID, name, content, image }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .user:
            self = .user(try container.decode(String.self, forKey: .text))
        case .assistant:
            self = .assistant(
                try container.decode(String.self, forKey: .text),
                calls: try container.decodeIfPresent([AIToolCall].self, forKey: .calls) ?? [],
                thinking: try container.decodeIfPresent([AIThinkingBlock].self, forKey: .thinking) ?? []
            )
        case .tool:
            self = .tool(callID: try container.decode(String.self, forKey: .callID), name: try container.decode(String.self, forKey: .name), content: try container.decode(String.self, forKey: .content))
        case .image:
            self = .image(try container.decode(Data.self, forKey: .image))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .user(let text):
            try container.encode(Kind.user, forKey: .kind)
            try container.encode(text, forKey: .text)
        case .assistant(let text, let calls, let thinking):
            try container.encode(Kind.assistant, forKey: .kind)
            try container.encode(text, forKey: .text)
            try container.encode(calls, forKey: .calls)
            if !thinking.isEmpty { try container.encode(thinking, forKey: .thinking) }
        case .tool(let callID, let name, let content):
            try container.encode(Kind.tool, forKey: .kind)
            try container.encode(callID, forKey: .callID)
            try container.encode(name, forKey: .name)
            try container.encode(content, forKey: .content)
        case .image(let data):
            try container.encode(Kind.image, forKey: .kind)
            try container.encode(data, forKey: .image)
        }
    }
}

/// What an agent run reports as it goes.
public enum AIAgentEvent: Sendable, Equatable {
    case text(String)
    /// The exact conversation the next turn can continue without rewriting its prefix.
    case checkpoint([AITurn])
    case toolStarted(AIToolCall)
    case toolFinished(AIToolCall, AIToolOutput)
    /// The connection dropped mid-reply and the step is being asked again: drop the text
    /// streamed since the last tool call.
    case retrying
    /// The run reached its step limit: this last step answers without tools, and the caller can offer to continue.
    case stepLimitReached
    /// Live or completed TTFT and tokens/sec stats for the active assistant step.
    case telemetry(AITurnTelemetry)
}

extension AIService {
    /// Runs the model with tools: it streams text, calls tools through `execute`, reads their
    /// results and keeps going until it answers or `maxSteps` rounds pass. Providers without
    /// tool support (and the on-device model) answer with text only.
    ///
    /// Calls in one step run in parallel, unless one of them is in `serialTools` (tools that
    /// change shared state, like clicking in a page); then they all run in the order given, and
    /// a failure skips the rest, since they were planned on the assumption it would work.
    /// Calls before the first serial one start as soon as they finish streaming.
    ///
    /// `stepModel`, a faster model, takes the steps between the first and the last. When it
    /// answers instead of calling tools, that answer is the reply; asking `model` to write it
    /// again would pay for the whole conversation a second time.
    public func agent(
        system: String,
        messages: [AIMessage],
        tools: [AITool],
        model: AIModelChoice,
        conversationID: String? = nil,
        stepModel: AIModelChoice? = nil,
        maxSteps: Int = 8,
        serialTools: Set<String> = [],
        continuing: [AITurn]? = nil,
        execute: @escaping @Sendable (AIToolCall) async -> AIToolOutput
    ) -> AsyncThrowingStream<AIAgentEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await runAgent(system: system, messages: messages, tools: tools, model: model, conversationID: conversationID, stepModel: stepModel, maxSteps: maxSteps, serialTools: serialTools, continuing: continuing, execute: execute) {
                        continuation.yield($0)
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish(throwing: CancellationError())
                } catch let error as URLError where error.code == .cancelled {
                    continuation.finish(throwing: CancellationError())
                } catch {
                    continuation.finish(throwing: (error as? RetriableHTTPError)?.error ?? error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// The newest messages that fit a cloud model's context with room left for tools and pages: a very long chat lets
    /// go of its oldest turns rather than being refused by the provider. What was just asked always goes. The budget
    /// is the model's own (`ProviderAPI.contextBudget`); the default suits a 128K model.
    /// When truncation is needed, it drops in fixed prefix-aligned chunks (25% of the budget) rather than sliding
    /// turn by turn, so stateless callers keep the exact same first message and cache prefix across many turns.
    static func recent(_ messages: [AIMessage], budget: Int = 240_000) -> [AIMessage] {
        guard !messages.isEmpty else { return [] }
        var total = 0
        var starts: [Int] = []
        starts.reserveCapacity(messages.count)
        for message in messages {
            starts.append(total)
            total += message.text.utf8.count
        }
        var cut = 0
        if total > budget {
            let chunk = max(1, budget / 4)
            let needed = total - budget
            let targetDrop = ((needed + chunk - 1) / chunk) * chunk
            if let index = messages.indices.first(where: { starts[$0] >= targetDrop && messages[$0].role == .user && total - starts[$0] <= budget }) {
                cut = index
            } else if let index = messages.indices.first(where: { messages[$0].role == .user && total - starts[$0] <= budget }) {
                cut = index
            } else {
                cut = messages.count - 1
            }
        }
        var recent = Array(messages[cut...])
        // A conversation opens with what the person said.
        while recent.count > 1, recent.first?.role != .user { recent.removeFirst() }
        return recent
    }

    private static func isRealUserTurn(_ turn: AITurn) -> Bool {
        guard case .user(let text) = turn else { return false }
        return text != outdatedScreenshot && text != droppedScreenshot
    }

    /// The same sliding window for an exact tool transcript. Orphaned tool results and images
    /// move with the assistant exchange before them, so the window opens at a real user turn.
    static func recentTurns(_ turns: [AITurn], budget: Int = 240_000) -> [AITurn] {
        guard !turns.isEmpty else { return [] }
        var total = 0
        var starts: [Int] = []
        starts.reserveCapacity(turns.count)
        for turn in turns {
            starts.append(total)
            total += contextLength(of: turn)
        }
        var cut = 0
        if total > budget {
            let chunk = max(1, budget / 4)
            let needed = total - budget
            let targetDrop = ((needed + chunk - 1) / chunk) * chunk
            if let index = turns.indices.first(where: { starts[$0] >= targetDrop && isRealUserTurn(turns[$0]) && total - starts[$0] <= budget }) {
                cut = index
            } else if let index = turns.indices.first(where: { isRealUserTurn(turns[$0]) && total - starts[$0] <= budget }) {
                cut = index
            } else {
                cut = turns.lastIndex(where: isRealUserTurn) ?? (turns.count - 1)
            }
        }
        var recent = Array(turns[cut...])
        while recent.count > 1, !isRealUserTurn(recent[0]) {
            recent.removeFirst()
        }
        return recent
    }

    private func runAgent(
        system: String,
        messages: [AIMessage],
        tools: [AITool],
        model: AIModelChoice,
        conversationID: String?,
        stepModel: AIModelChoice?,
        maxSteps: Int,
        serialTools: Set<String>,
        continuing: [AITurn]?,
        execute: @escaping @Sendable (AIToolCall) async -> AIToolOutput,
        emit: @escaping @Sendable (AIAgentEvent) -> Void
    ) async throws {
        let modelID = resolvedModelID(model)
        let budget = ProviderAPI.contextBudget(for: modelID, provider: model.provider)
        var turns = continuing.map { Self.recentTurns($0, budget: budget) } ?? Self.recent(messages, budget: budget).map { $0.role == .user ? AITurn.user($0.text) : AITurn.assistant($0.text) }
        guard model.provider != .onDevice, !tools.isEmpty else {
            var text = ""
            if model.provider == .onDevice {
                try await OnDeviceModel.stream(system: system, messages: messages, onReset: {
                    text = ""
                    emit(.retrying)
                }) { delta in
                    text += delta
                    emit(.text(delta))
                }
            } else {
                _ = try await resilientStep(provider: model.provider, modelID: modelID, system: system, turns: turns, tools: [], toolsLocked: false, conversationID: conversationID, thinking: model.thinking, serviceTier: model.serviceTier, onRetry: {
                    text = ""
                    emit(.retrying)
                }, onTelemetry: {
                    emit(.telemetry($0))
                }) { delta in
                    text += delta
                    emit(.text(delta))
                }
            }
            if !text.isEmpty {
                turns.append(.assistant(text))
                emit(.checkpoint(turns))
            }
            return
        }

        var activeTools = tools
        var stateTurns: [String: [(index: Int, summary: String)]] = [:]
        // Hydrate carried-over images so switching to a text-only model on a later turn still triggers fallback
        // and screenshot cover retirement accounts for images already in the transcript.
        let existingImageIndices = turns.indices.filter { if case .image = turns[$0] { true } else { false } }
        var imageTurns: [(index: Int, covers: Int, evaluated: Bool)] = existingImageIndices.enumerated().map { offset, idx in
            let later = existingImageIndices.count - 1 - offset
            return (index: idx, covers: later, evaluated: later >= 2)
        }
        var attachImages = true

        /// Where a turn ends in the serialized conversation, in the rough character units the
        /// cache rule uses. Rewrites before it are included, so the same rule applies every step.
        func endOfTurns(through index: Int? = nil) -> Int {
            let count = index.map { min($0 + 1, turns.count) } ?? turns.count
            return turns[..<count].reduce(0) { $0 + Self.contextLength(of: $1) + 1 }
        }
        // Anthropic extended thinking requires signed thinking blocks on every assistant message in the current turn;
        // switching to a separate step model mid-turn would either drop thinking blocks (HTTP 400) or lose thinking.
        let usesAnthropicThinking = model.provider.isAnthropicProtocol
            && model.thinking != nil && model.thinking != .off
            && (model.provider == .customAnthropic || ProviderAPI.supportsAnthropicThinking(modelID))
        var helper = usesAnthropicThinking ? nil : stepModel.flatMap { choice -> (provider: AIProviderKind, modelID: String)? in
            let id = resolvedModelID(choice)
            guard choice.provider != .onDevice, choice.provider != model.provider || id != modelID else { return nil }
            return (choice.provider, id)
        }
        let early = EarlyCalls(tools: activeTools, serialTools: serialTools, execute: execute, emit: emit)
        defer { early.cancelAll() }
        /// What the conversation may hold, in UTF-8 bytes; tightened whenever the provider still says input is too long.
        var room = budget

        for step in 0..<max(1, maxSteps) {
            try Task.checkCancellation()
            let last = step == maxSteps - 1
            if last, step > 0 { emit(.stepLimitReached) }
            let reply = StepReply()

            func ask(provider: AIProviderKind, modelID: String, held: Bool, thinking: ThinkingLevel? = nil, serviceTier: String? = nil) async throws -> (calls: [AIToolCall], thinking: [AIThinkingBlock]) {
                reply.text = ""
                reply.held = held
                reply.shown = false
                early.restart()
                var capturedThinking: [AIThinkingBlock] = []
                let calls = try await resilientStep(provider: provider, modelID: modelID, system: system, turns: turns, tools: activeTools, toolsLocked: last, conversationID: conversationID, thinking: thinking, serviceTier: serviceTier, onRetry: {
                    reply.text = ""
                    capturedThinking = []
                    if reply.shown { emit(.retrying) }
                    reply.shown = false
                }, onCallReady: { call in
                    reply.release(emit)
                    if !last { early.ready(call) }
                }, onThinking: { blocks in
                    capturedThinking = blocks
                }, onTelemetry: { stats in
                    if !held { emit(.telemetry(stats)) }
                }) { delta in
                    reply.text += delta
                    if !reply.held {
                        reply.shown = true
                        emit(.text(delta))
                    }
                }
                return (calls, capturedThinking)
            }

            func run() async throws -> (calls: [AIToolCall], thinking: [AIThinkingBlock]) {
                if let stepper = helper, step > 0, !last {
                    do {
                        let outcome = try await ask(provider: stepper.provider, modelID: stepper.modelID, held: true, thinking: stepModel?.thinking, serviceTier: stepModel?.serviceTier)
                        if !outcome.calls.isEmpty {
                            reply.release(emit)
                            return outcome
                        }
                        if !reply.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            reply.release(emit)
                            return ([], outcome.thinking)
                        }
                    } catch where !Task.isCancelled {
                        // A step model that can't run (a bad id, a missing key, or rejecting screenshots) drops out so
                        // the main model keeps the run and its vision intact.
                        helper = nil
                    }
                    if reply.shown { emit(.retrying) }
                }
                return try await ask(provider: model.provider, modelID: modelID, held: false, thinking: model.thinking, serviceTier: model.serviceTier)
            }

            let outcome: (calls: [AIToolCall], thinking: [AIThinkingBlock])
            do {
                outcome = try await run()
            } catch let AIError.http(status, message) where Self.isTooLong(status: status, message: message) {
                // Only when the provider says the input is too long does a run retire older results and screenshots;
                // stop immediately if compaction can't shrink the transcript any further.
                let before = Self.totalContextLength(of: turns)
                if before <= room { room = max(1_024, before / 2) }
                Self.fit(&turns, within: room, protected: Set(stateTurns.values.joined().map(\.index)))
                imageTurns.removeAll { if case .image = turns[$0.index] { false } else { true } }
                guard Self.totalContextLength(of: turns) < before else {
                    throw AIError.http(status: status, message: message)
                }
                if reply.shown { emit(.retrying) }
                outcome = try await run()
            } catch let AIError.http(status, message) where !imageTurns.isEmpty && Self.rejectsImages(status: status, message: message) {
                attachImages = false
                for image in imageTurns { turns[image.index] = .user(Self.droppedScreenshot) }
                imageTurns = []
                if reply.shown { emit(.retrying) }
                outcome = try await run()
            } catch let AIError.http(status, message) where step == 0 && reply.text.isEmpty && Self.rejectsTools(status: status, message: message) {
                // The model can't use tools: answer without them.
                activeTools = []
                var fallback = ""
                _ = try await resilientStep(provider: model.provider, modelID: modelID, system: system, turns: turns, tools: [], toolsLocked: false, conversationID: conversationID, thinking: model.thinking, serviceTier: model.serviceTier, onRetry: {
                    fallback = ""
                    emit(.retrying)
                }, onTelemetry: {
                    emit(.telemetry($0))
                }) { delta in
                    fallback += delta
                    emit(.text(delta))
                }
                if !fallback.isEmpty {
                    turns.append(.assistant(fallback))
                    emit(.checkpoint(turns))
                }
                return
            }
            let calls = outcome.calls
            let thinkingBlocks = outcome.thinking
            guard !calls.isEmpty, !last else {
                if !reply.text.isEmpty {
                    turns.append(.assistant(reply.text, thinking: thinkingBlocks))
                    emit(.checkpoint(turns))
                }
                return
            }
            turns.append(.assistant(reply.text, calls: calls, thinking: thinkingBlocks))
            let started = early.take()
            let finalArgumentsByID = Dictionary(calls.map { ($0.id, $0.arguments) }, uniquingKeysWith: { _, latest in latest })
            var reusable: [String: Task<AIToolOutput, Never>] = [:]
            for (id, entry) in started {
                if finalArgumentsByID[id] == entry.arguments {
                    reusable[id] = entry.task
                } else {
                    entry.task.cancel()
                }
            }

            let outputs: [AIToolOutput?]
            if calls.contains(where: { serialTools.contains($0.name) }) {
                var results: [AIToolOutput?] = []
                var failed: AIToolCall?
                for (index, original) in calls.enumerated() {
                    try Task.checkCancellation()
                    if let failed {
                        results.append(.failure("Skipped because \(failed.name) before it failed. Look at the newest page state and try again."))
                        continue
                    }
                    let output: AIToolOutput
                    if let task = reusable[original.id] {
                        output = await EarlyCalls.value(of: task)
                    } else {
                        var call = original
                        call.laterInStep = calls.count - 1 - index
                        emit(.toolStarted(call))
                        output = await execute(call)
                        emit(.toolFinished(call, output))
                    }
                    results.append(output)
                    if !output.ok, serialTools.contains(original.name) { failed = original }
                }
                outputs = results
            } else {
                for call in calls where reusable[call.id] == nil { emit(.toolStarted(call)) }
                outputs = await withTaskGroup(of: (Int, AIToolOutput).self) { group in
                    for (index, call) in calls.enumerated() {
                        if let task = reusable[call.id] {
                            group.addTask { (index, await EarlyCalls.value(of: task)) }
                        } else {
                            group.addTask {
                                let output = await execute(call)
                                emit(.toolFinished(call, output))
                                return (index, output)
                            }
                        }
                    }
                    var results = [AIToolOutput?](repeating: nil, count: calls.count)
                    for await (index, output) in group { results[index] = output }
                    return results
                }
            }
            try Task.checkCancellation()
            var screenshot: Data?
            for (call, output) in zip(calls, outputs) {
                if let output, let key = output.stateKey {
                    if !output.isDelta {
                        let coverStart = endOfTurns()
                        let earlierEntries = stateTurns[key] ?? []
                        let ends = earlierEntries.map { endOfTurns(through: $0.index) }
                        var prefixInvalidated = false
                        for (earlier, end) in zip(earlierEntries, ends) {
                            guard case .tool(let id, let name, let content) = turns[earlier.index] else { continue }
                            let replacement = "(Outdated: an earlier state, replaced by a later result. It was: \(earlier.summary))"
                            let length = content.utf8.count
                            // Never inflate context by replacing a short result with a longer placeholder.
                            guard length > replacement.utf8.count else { continue }
                            // Once an earlier state in this chain retired, the prefix after it is already rewritten,
                            // so retiring its trailing deltas saves tokens with zero extra cache cost.
                            guard prefixInvalidated || coverStart - end <= length else { continue }
                            turns[earlier.index] = .tool(callID: id, name: name, content: replacement)
                            prefixInvalidated = true
                        }
                        stateTurns[key] = []
                    }
                    stateTurns[key, default: []].append((turns.count, output.summary))
                }
                turns.append(.tool(callID: call.id, name: call.name, content: output?.content ?? "Error: no result"))
                if attachImages, let image = output?.image { screenshot = image }
            }
            if let screenshot {
                let coverStart = endOfTurns()
                for index in imageTurns.indices {
                    imageTurns[index].covers += 1
                    guard imageTurns[index].covers == 2, !imageTurns[index].evaluated else { continue }
                    imageTurns[index].evaluated = true
                    let image = imageTurns[index]
                    let end = endOfTurns(through: image.index)
                    // Keep the newest two pictures for comparison. Once an earlier one has its
                    // second cover, retire it only when the picture it saves is large enough to
                    // justify rewriting the cached prefix after it.
                    guard coverStart - end <= Self.imageContextLength * 3 else { continue }
                    turns[image.index] = .user(Self.outdatedScreenshot)
                }
                imageTurns.append((turns.count, 0, false))
                turns.append(.image(screenshot))
            }
            emit(.checkpoint(turns))
        }
    }

    /// Fits `turns` into `budget` UTF-8 bytes by turning the oldest tool results into a one-line note. It never touches
    /// the newest eight turns, anything the person or model said (an `ask_user` answer included), or `protected`
    /// turns (the page state later diffs build on). When it must retire, it retires down to three quarters of the
    /// budget at once, so the cached prefix holds for many steps instead of shifting every step. A result no longer
    /// than its note stays.
    static func fit(_ turns: inout [AITurn], within budget: Int, protected: Set<Int> = []) {
        var total = totalContextLength(of: turns)
        guard total > budget else { return }
        let target = budget * 3 / 4
        for index in turns.indices.dropLast(8) where total > target && !protected.contains(index) {
            switch turns[index] {
            case .tool(let callID, let name, let content):
                guard !keptTools.contains(name), !content.hasPrefix(retiredPrefix) else { continue }
                let note = "\(retiredPrefix) \(name) returned \(content.utf8.count) bytes here; ask again if you need it.)"
                guard content.utf8.count > note.utf8.count else { continue }
                total -= content.utf8.count - note.utf8.count
                turns[index] = .tool(callID: callID, name: name, content: note)
            case .image:
                total -= imageContextLength - outdatedScreenshot.utf8.count
                turns[index] = .user(outdatedScreenshot)
            case .user, .assistant:
                continue
            }
        }
        // If screenshots inside the newest turns still overflow the budget, retire older ones while keeping the newest screenshot.
        if total > budget {
            let remainingImages = turns.indices.filter {
                if case .image = turns[$0] { return !protected.contains($0) }
                return false
            }
            for index in remainingImages.dropLast() where total > target {
                total -= imageContextLength - outdatedScreenshot.utf8.count
                turns[index] = .user(outdatedScreenshot)
            }
        }
    }

    /// Results that hold the person's own words.
    static let keptTools: Set<String> = ["ask_user"]

    static let retiredPrefix = "(An earlier result:"

    /// The provider's "too much input" answers: Anthropic's "prompt is too long", OpenAI's `context_length_exceeded`,
    /// and the resellers' versions.
    static func isTooLong(status: Int, message: String) -> Bool {
        guard [400, 413].contains(status) else { return false }
        let text = message.lowercased()
        return ["prompt is too long", "context_length_exceeded", "maximum context length", "context window", "too many tokens",
                "input is too long", "request too large", "exceeds the context"].contains { text.contains($0) }
    }

    public static let outdatedScreenshot = "(An earlier screenshot was here; it's outdated.)"
    static let droppedScreenshot = "(A screenshot was here, but this model can't read images.)"
    /// What a picture counts for beside text: about what a model is charged for one, in characters.
    private static let imageContextLength = 6_000

    /// The serialized size used by the cache-retirement rule. Exact provider framing matters less
    /// than keeping the same measurement on every step.
    private static func totalContextLength(of turns: [AITurn]) -> Int {
        turns.reduce(0) { $0 + contextLength(of: $1) }
    }

    private static func contextLength(of turn: AITurn) -> Int {
        switch turn {
        case .user(let text):
            return text.utf8.count
        case .assistant(let text, let calls, let thinking):
            let thinkingBytes = thinking.reduce(0) { $0 + ($1.thinking?.utf8.count ?? 0) + ($1.signature?.utf8.count ?? 0) + ($1.redactedData?.utf8.count ?? 0) }
            return text.utf8.count + thinkingBytes + calls.reduce(0) { $0 + $1.id.utf8.count + $1.name.utf8.count + $1.arguments.utf8.count }
        case .tool(let callID, let name, let content):
            return callID.utf8.count + name.utf8.count + content.utf8.count
        case .image:
            return imageContextLength
        }
    }

    /// Waits before each retry of a dropped step or provider 429/overload; honors `Retry-After` when present.
    public static let retryDelays: [Duration] = [
        .milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(8),
        .seconds(15), .seconds(30), .seconds(45), .seconds(60), .seconds(60),
    ]

    static func retryDelay(attempt: Int, retryAfter: TimeInterval?) -> Duration {
        if let retryAfter {
            return .milliseconds(Int((min(max(retryAfter, 0.5), 300) * 1000).rounded()))
        }
        return retryDelays[attempt]
    }

    /// One model round that survives a dropped connection or rate limit by asking again. Finished tool steps
    /// are already in `turns`, so only this round repeats. Only the first attempt reports calls
    /// as they finish streaming, so a call started early is never started twice.
    private func resilientStep(
        provider: AIProviderKind,
        modelID: String,
        system: String,
        turns: [AITurn],
        tools: [AITool],
        toolsLocked: Bool,
        conversationID: String?,
        thinking: ThinkingLevel? = nil,
        serviceTier: String? = nil,
        onRetry: () -> Void,
        onCallReady: (AIToolCall) -> Void = { _ in },
        onThinking: ([AIThinkingBlock]) -> Void = { _ in },
        onTelemetry: (AITurnTelemetry) -> Void = { _ in },
        onText: (String) -> Void
    ) async throws -> [AIToolCall] {
        var attempt = 0
        while true {
            var streamed = false
            do {
                return try await streamStep(provider: provider, modelID: modelID, system: system, turns: turns, tools: tools, toolsLocked: toolsLocked, conversationID: conversationID, thinking: thinking, serviceTier: serviceTier, onCallReady: { call in
                    if attempt == 0 { onCallReady(call) }
                }, onThinking: onThinking, onTelemetry: onTelemetry) {
                    streamed = true
                    onText($0)
                }
            } catch {
                let unwrapped: Error = (error as? RetriableHTTPError)?.error ?? error
                let retryAfter = (error as? RetriableHTTPError)?.retryAfter
                guard attempt < Self.retryDelays.count && Self.isTransient(unwrapped) else { throw unwrapped }
                try Task.checkCancellation()
                if streamed || retryAfter != nil { onRetry() }
                try await Task.sleep(for: Self.retryDelay(attempt: attempt, retryAfter: retryAfter))
                attempt += 1
            }
        }
    }
    public static func isTransient(_ error: Error) -> Bool {
        let error = (error as? RetriableHTTPError)?.error ?? error
        if let error = error as? AIError, case .http(let status, _) = error {
            return [408, 425, 429, 500, 502, 503, 504, 529].contains(status)
        }
        if let error = error as? URLError {
            let codes: Set<URLError.Code> = [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .dataNotAllowed, .secureConnectionFailed, .backgroundSessionWasDisconnected]
            return codes.contains(error.code)
        }
        let ns = error as NSError
        // ECONNABORTED and ECONNRESET: the socket iOS tears down when it suspends the app.
        return ns.domain == NSPOSIXErrorDomain && [53, 54, 57].contains(ns.code)
    }

    static func rejectsTools(status: Int, message: String) -> Bool {
        guard (400..<500).contains(status) else { return false }
        let lower = message.lowercased()
        return lower.contains("tool") || lower.contains("function")
    }

    static func rejectsImages(status: Int, message: String) -> Bool {
        guard (400..<500).contains(status) else { return false }
        let lower = message.lowercased()
        return ["image", "vision", "multimodal"].contains { lower.contains($0) }
    }
}

/// One step's reply, filled in from non-escaping callbacks. A held reply keeps its text back
/// until the step shows it's calling tools.
private final class StepReply: @unchecked Sendable {
    var text = ""
    var held = false
    /// Whether any of `text` has gone out as events.
    var shown = false

    func release(_ emit: (AIAgentEvent) -> Void) {
        guard held else { return }
        held = false
        guard !text.isEmpty else { return }
        shown = true
        emit(.text(text))
    }
}

/// Read-only calls started while their step is still streaming. Only touched from the agent's
/// own task.
private final class EarlyCalls: @unchecked Sendable {
    struct Entry {
        let arguments: String
        let task: Task<AIToolOutput, Never>
    }

    private let requiredKeys: [String: [String]]
    private let serialTools: Set<String>
    private let execute: @Sendable (AIToolCall) async -> AIToolOutput
    private let emit: @Sendable (AIAgentEvent) -> Void
    private var entries: [String: Entry] = [:]
    /// Set once a serial call shows up; later calls may depend on what it changes.
    private var blocked = false

    init(tools: [AITool], serialTools: Set<String>, execute: @escaping @Sendable (AIToolCall) async -> AIToolOutput, emit: @escaping @Sendable (AIAgentEvent) -> Void) {
        self.requiredKeys = Dictionary(uniqueKeysWithValues: tools.map { tool in
            let keys: [String] = if case .array(let items) = tool.parameters["required"] {
                items.compactMap(\.string)
            } else {
                []
            }
            return (tool.name, keys)
        })
        self.serialTools = serialTools
        self.execute = execute
        self.emit = emit
    }

    func ready(_ call: AIToolCall) {
        guard !blocked else { return }
        if serialTools.contains(call.name) {
            blocked = true
            return
        }
        guard entries[call.id] == nil, hasCompleteArguments(call.arguments, for: call.name) else { return }
        emit(.toolStarted(call))
        entries[call.id] = Entry(arguments: call.arguments, task: Task { [execute, emit] in
            let output = await execute(call)
            emit(.toolFinished(call, output))
            return output
        })
    }

    /// A fresh stream for the same step. Calls already started stay, so a matching id reuses them.
    func restart() {
        blocked = false
    }

    func take() -> [String: Entry] {
        defer {
            entries = [:]
            blocked = false
        }
        return entries
    }

    func cancelAll() {
        for entry in entries.values { entry.task.cancel() }
    }

    static func value(of task: Task<AIToolOutput, Never>) async -> AIToolOutput {
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    private func hasCompleteArguments(_ arguments: String, for toolName: String) -> Bool {
        let required = requiredKeys[toolName] ?? []
        let trimmed = arguments.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return required.isEmpty }
        guard case .object(let object) = JSONValue.parse(trimmed) else { return false }
        return required.allSatisfy { object[$0] != nil }
    }
}
