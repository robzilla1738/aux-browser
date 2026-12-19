import AuxCore
import Foundation
import Synchronization

public enum AIProviderKind: String, Codable, Sendable, CaseIterable, Identifiable {
    case onDevice, anthropic, openAI, gemini, xai, openRouter, aiGateway, customOpenAI, customAnthropic

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .onDevice: "On-device"
        case .anthropic: "Anthropic"
        case .openAI: "OpenAI"
        case .gemini: "Google Gemini"
        case .xai: "xAI"
        case .openRouter: "OpenRouter"
        case .aiGateway: "Vercel AI Gateway"
        case .customOpenAI: "Custom OpenAI-Compatible"
        case .customAnthropic: "Custom Anthropic-Compatible"
        }
    }

    public var needsKey: Bool {
        switch self {
        case .onDevice, .customOpenAI, .customAnthropic: false
        case .anthropic, .openAI, .gemini, .xai, .openRouter, .aiGateway: true
        }
    }

    public var isCustom: Bool { self == .customOpenAI || self == .customAnthropic }

    public var keyPlaceholder: String {
        switch self {
        case .onDevice: ""
        case .anthropic: "sk-ant-…"
        case .openAI: "sk-…"
        case .gemini: "AIza…"
        case .xai: "xai-…"
        case .openRouter: "sk-or-…"
        case .aiGateway: "vck_…"
        case .customOpenAI, .customAnthropic: "Optional API key"
        }
    }

    public var endpointPlaceholder: String {
        switch self {
        case .customOpenAI: "http://192.168.1.10:11434/v1"
        case .customAnthropic: "https://proxy.example.com/v1"
        default: ""
        }
    }

    public var keyHelpURL: URL? {
        switch self {
        case .onDevice, .customOpenAI, .customAnthropic: nil
        case .anthropic: URL(string: "https://console.anthropic.com/settings/keys")
        case .openAI: URL(string: "https://platform.openai.com/api-keys")
        case .gemini: URL(string: "https://aistudio.google.com/apikey")
        case .xai: URL(string: "https://console.x.ai")
        case .openRouter: URL(string: "https://openrouter.ai/keys")
        case .aiGateway: URL(string: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys")
        }
    }
}

/// How hard a reasoning-capable cloud model thinks before answering.
public enum ThinkingLevel: String, Codable, Sendable, CaseIterable, Identifiable {
    case off, low, medium, high, max

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .off: "Off"
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .max: "Max"
        }
    }

    var openAIValue: String {
        switch self {
        case .off: "none"
        case .low: "low"
        case .medium: "medium"
        case .high: "high"
        case .max: "xhigh"
        }
    }

    var anthropicBudget: Int {
        switch self {
        case .off: 0
        case .low: 4_096
        case .medium: 10_240
        case .high: 24_576
        case .max: 49_152
        }
    }
}

/// Saved base URLs for custom OpenAI- and Anthropic-compatible endpoints (Ollama, LM Studio, vLLM, Tailscale, proxies).
public enum CustomEndpointStore {
    private static let lock = Mutex<[AIProviderKind: String]>([:])
    private static let keyPrefix = "aux.ai.endpoint."

    public static func baseURLString(for provider: AIProviderKind) -> String? {
        guard provider.isCustom else { return nil }
        return lock.withLock { cache in
            if let cached = cache[provider] { return cached.isEmpty ? nil : cached }
            let stored = UserDefaults.standard.string(forKey: keyPrefix + provider.rawValue)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            cache[provider] = stored
            return stored.isEmpty ? nil : stored
        }
    }

    public static func baseURL(for provider: AIProviderKind) -> URL? {
        guard let raw = baseURLString(for: provider) else { return nil }
        let trimmed = raw.hasSuffix("/") ? String(raw.dropLast()) : raw
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme), url.host() != nil else { return nil }
        return url
    }

    public static func setBaseURL(_ raw: String?, for provider: AIProviderKind) {
        guard provider.isCustom else { return }
        let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        lock.withLock { $0[provider] = cleaned }
        if cleaned.isEmpty {
            UserDefaults.standard.removeObject(forKey: keyPrefix + provider.rawValue)
        } else {
            UserDefaults.standard.set(cleaned, forKey: keyPrefix + provider.rawValue)
        }
    }
}

public struct AIModelChoice: Codable, Sendable, Hashable {
    public var provider: AIProviderKind
    public var modelID: String
    public var thinking: ThinkingLevel?
    /// Optional OpenAI service tier (`auto`, `default`, `priority`, `flex`); `"priority"` enables Fast mode.
    public var serviceTier: String?

    public init(provider: AIProviderKind, modelID: String, thinking: ThinkingLevel? = nil, serviceTier: String? = nil) {
        self.provider = provider
        self.modelID = modelID
        self.thinking = thinking
        let trimmed = serviceTier?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.serviceTier = trimmed?.isEmpty == false ? trimmed : nil
    }

    public static let onDevice = AIModelChoice(provider: .onDevice, modelID: "apple-foundation")
}

/// Structured output constraint passed to provider APIs (`response_format` / `text.format` / `output_config.format`).
public enum AIResponseFormat: Sendable, Hashable {
    case text
    case jsonObject
    case jsonSchema(name: String, schema: JSONValue, strict: Bool = true)
}

/// Live or completed speed stats for a standalone on-phone turn.
public struct AITurnTelemetry: Sendable, Equatable, Hashable {
    public var ttftMs: Double?
    public var elapsedMs: Int
    public var outputTokens: Int
    public var tokensPerSec: Double?
    public var estimated: Bool

    public init(ttftMs: Double? = nil, elapsedMs: Int = 0, outputTokens: Int = 0,
                tokensPerSec: Double? = nil, estimated: Bool = true) {
        self.ttftMs = ttftMs
        self.elapsedMs = elapsedMs
        self.outputTokens = outputTokens
        self.tokensPerSec = tokensPerSec
        self.estimated = estimated
    }
}

/// Thread-safe per-key failover cooldown tracker so multi-key providers automatically rotate past failing keys.
public final class AIKeyFailoverPool: Sendable {
    private struct KeyID: Hashable {
        let provider: AIProviderKind
        let key: String
    }

    private let cooldowns = Mutex<[KeyID: Date]>([:])

    public init() {}

    public func ordered(_ keys: [String], for provider: AIProviderKind, now: Date = .now) -> [String] {
        guard keys.count > 1 else { return keys }
        return cooldowns.withLock { map in
            var healthy: [String] = []
            var cooling: [(String, Date)] = []
            for key in keys {
                let id = KeyID(provider: provider, key: key)
                if let until = map[id] {
                    if until > now {
                        cooling.append((key, until))
                    } else {
                        map.removeValue(forKey: id)
                        healthy.append(key)
                    }
                } else {
                    healthy.append(key)
                }
            }
            return healthy + cooling.sorted { $0.1 < $1.1 }.map(\.0)
        }
    }

    public func markFailed(_ key: String, for provider: AIProviderKind, cooldown: TimeInterval, now: Date = .now) {
        guard !key.isEmpty, cooldown > 0 else { return }
        cooldowns.withLock { $0[KeyID(provider: provider, key: key)] = now.addingTimeInterval(cooldown) }
    }

    public func markHealthy(_ key: String, for provider: AIProviderKind) {
        guard !key.isEmpty else { return }
        cooldowns.withLock { _ = $0.removeValue(forKey: KeyID(provider: provider, key: key)) }
    }

    public static func failoverCooldown(for error: Error) -> TimeInterval? {
        let retryAfter = (error as? RetriableHTTPError)?.retryAfter
        let unwrapped = (error as? RetriableHTTPError)?.error ?? error
        guard case AIError.http(let status, _) = unwrapped else { return nil }
        switch status {
        case 401, 402, 403: return 300
        case 429: return max(5, retryAfter ?? 60)
        case 500...599: return 30
        default: return nil
        }
    }
}

public struct AIMessage: Codable, Sendable, Hashable {
    public enum Role: String, Codable, Sendable { case user, assistant }
    public var role: Role
    public var text: String

    public init(role: Role, text: String) {
        self.role = role
        self.text = text
    }
}

public enum AIError: Error, Sendable, Equatable, LocalizedError {
    case missingKey(AIProviderKind)
    case onDeviceUnavailable(String)
    case http(status: Int, message: String)
    case badResponse(String)

    public var errorDescription: String? {
        switch self {
        case .missingKey(let p): "Add your \(p.title) key in Settings › AI."
        case .onDeviceUnavailable(let why): why
        case .http(402, _): "Your AI account is out of credit. Add credit with your provider, or pick a cheaper model in Settings › AI."
        case .http(let status, let message): "The provider answered \(status): \(message)"
        case .badResponse(let why): "The provider sent something unexpected. \(why)"
        }
    }
}

/// Stores provider keys in the Keychain. Keys never leave the device except to their provider.
public protocol AIKeyStore: Sendable {
    func key(for provider: AIProviderKind) -> String?
    func setKey(_ key: String?, for provider: AIProviderKind)
}

public enum OnDeviceStatus: Sendable, Equatable {
    case available
    case unavailable(String)
}

public struct AIService: Sendable {
    public let keys: any AIKeyStore
    public let session: URLSession
    public let failover: AIKeyFailoverPool

    public init(keys: any AIKeyStore, session: URLSession = .shared, failover: AIKeyFailoverPool = AIKeyFailoverPool()) {
        self.keys = keys
        self.session = session
        self.failover = failover
    }

    public static var onDeviceStatus: OnDeviceStatus { OnDeviceModel.status }

    /// Whether `provider` has everything it needs to run: Apple Intelligence availability, a custom base URL, or a saved key.
    public func isConfigured(_ provider: AIProviderKind) -> Bool {
        switch provider {
        case .onDevice: Self.onDeviceStatus == .available
        case .customOpenAI, .customAnthropic: CustomEndpointStore.baseURL(for: provider) != nil
        default: key(for: provider) != nil
        }
    }

    /// Providers ready to use: on-device first when Apple Intelligence is available, then every provider with a saved key or custom endpoint.
    public func configuredProviders() -> [AIProviderKind] {
        AIProviderKind.allCases.filter(isConfigured)
    }

    /// Streams text deltas for a conversation. Cancelling the consuming task (or dropping the stream) cancels the request.
    public func stream(
        system: String,
        messages: [AIMessage],
        model: AIModelChoice,
        responseFormat: AIResponseFormat? = nil,
        onTelemetry: (@Sendable (AITurnTelemetry) -> Void)? = nil
    ) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await run(system: system, messages: messages, model: model, responseFormat: responseFormat, onTelemetry: onTelemetry) {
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

    /// Runs a structured-output completion (`response_format` / `text.format` / `output_config.format`) and returns the full response text.
    public func completeStructured(
        system: String,
        messages: [AIMessage],
        model: AIModelChoice,
        responseFormat: AIResponseFormat = .jsonObject
    ) async throws -> String {
        var collected = ""
        for try await chunk in stream(system: system, messages: messages, model: model, responseFormat: responseFormat) {
            collected += chunk
        }
        return collected
    }

    func key(for provider: AIProviderKind) -> String? {
        candidateKeys(for: provider).first
    }

    /// All configured keys for `provider`, ordered with healthy keys ahead of cooled-down keys.
    func candidateKeys(for provider: AIProviderKind) -> [String] {
        guard provider != .onDevice else { return [] }
        return failover.ordered(keys.keys(for: provider), for: provider)
    }

    func requireKey(_ provider: AIProviderKind) throws -> String {
        try requireKeys(provider)[0]
    }

    func requireKeys(_ provider: AIProviderKind) throws -> [String] {
        if provider.isCustom {
            guard CustomEndpointStore.baseURL(for: provider) != nil else {
                throw AIError.badResponse("Set the base URL for \(provider.title) in Settings › AI.")
            }
            let configured = candidateKeys(for: provider)
            return configured.isEmpty ? [""] : configured
        }
        let configured = candidateKeys(for: provider)
        guard !configured.isEmpty else { throw AIError.missingKey(provider) }
        return configured
    }

    func resolvedModelID(_ model: AIModelChoice) -> String {
        let modelID = model.modelID.trimmingCharacters(in: .whitespacesAndNewlines)
        return modelID.isEmpty ? Self.defaultModel(for: model.provider) : modelID
    }

    private func run(
        system: String,
        messages: [AIMessage],
        model: AIModelChoice,
        responseFormat: AIResponseFormat? = nil,
        onTelemetry: (@Sendable (AITurnTelemetry) -> Void)? = nil,
        yield: (String) -> Void
    ) async throws {
        switch model.provider {
        case .onDevice:
            let started = ContinuousClock.now
            var firstToken: ContinuousClock.Instant?
            var chars = 0
            try await OnDeviceModel.stream(system: system, messages: messages) { delta in
                if firstToken == nil, !delta.isEmpty { firstToken = ContinuousClock.now }
                chars += delta.count
                yield(delta)
            }
            if let onTelemetry, chars > 0 {
                onTelemetry(Self.makeTelemetry(started: started, firstToken: firstToken, outputChars: chars, reportedOutputTokens: nil))
            }
        default:
            let turns = messages.map { $0.role == .user ? AITurn.user($0.text) : AITurn.assistant($0.text) }
            let modelID = resolvedModelID(model)
            var attempt = 0
            while true {
                do {
                    _ = try await streamStep(
                        provider: model.provider,
                        modelID: modelID,
                        system: system,
                        turns: turns,
                        tools: [],
                        toolsLocked: false,
                        thinking: model.thinking,
                        serviceTier: model.serviceTier,
                        responseFormat: responseFormat,
                        onTelemetry: onTelemetry ?? { _ in },
                        onText: yield
                    )
                    return
                } catch let retriable as RetriableHTTPError {
                    // RetriableHTTPError only fires before any response bytes stream, so retrying here never duplicates text.
                    guard attempt < Self.retryDelays.count, Self.isTransient(retriable.error) else { throw retriable.error }
                    try Task.checkCancellation()
                    try await Task.sleep(for: Self.retryDelay(attempt: attempt, retryAfter: retriable.retryAfter))
                    attempt += 1
                }
            }
        }
    }

    /// One model round: streams text through `onText`, fails over across backup API keys on pre-token failures,
    /// tracks live TTFT & tok/s telemetry, and returns the tool calls it asked for.
    /// `toolsLocked` keeps the tools visible but tells the model to answer in text.
    /// `onCallReady` gets each call once its arguments are complete, before the stream ends.
    func streamStep(
        provider: AIProviderKind,
        modelID: String,
        system: String,
        turns: [AITurn],
        tools: [AITool],
        toolsLocked: Bool,
        conversationID: String? = nil,
        thinking: ThinkingLevel? = nil,
        serviceTier: String? = nil,
        responseFormat: AIResponseFormat? = nil,
        onCallReady: (AIToolCall) -> Void = { _ in },
        onThinking: ([AIThinkingBlock]) -> Void = { _ in },
        onTelemetry: (AITurnTelemetry) -> Void = { _ in },
        onText: (String) -> Void
    ) async throws -> [AIToolCall] {
        let candidateList = try requireKeys(provider)
        var lastError: Error?
        for (index, key) in candidateList.enumerated() {
            var emittedOutput = false
            do {
                let calls = try await streamStepWithKey(
                    provider: provider,
                    key: key,
                    modelID: modelID,
                    system: system,
                    turns: turns,
                    tools: tools,
                    toolsLocked: toolsLocked,
                    conversationID: conversationID,
                    thinking: thinking,
                    serviceTier: serviceTier,
                    responseFormat: responseFormat,
                    onCallReady: { call in
                        emittedOutput = true
                        onCallReady(call)
                    },
                    onThinking: onThinking,
                    onTelemetry: onTelemetry,
                    onText: { delta in
                        if !delta.isEmpty { emittedOutput = true }
                        onText(delta)
                    }
                )
                failover.markHealthy(key, for: provider)
                return calls
            } catch {
                lastError = error
                if !emittedOutput, let cooldown = AIKeyFailoverPool.failoverCooldown(for: error) {
                    failover.markFailed(key, for: provider, cooldown: cooldown)
                    if index + 1 < candidateList.count {
                        try Task.checkCancellation()
                        continue
                    }
                }
                throw error
            }
        }
        throw lastError ?? AIError.missingKey(provider)
    }

    private func streamStepWithKey(
        provider: AIProviderKind,
        key: String,
        modelID: String,
        system: String,
        turns: [AITurn],
        tools: [AITool],
        toolsLocked: Bool,
        conversationID: String?,
        thinking: ThinkingLevel?,
        serviceTier: String?,
        responseFormat: AIResponseFormat?,
        onCallReady: (AIToolCall) -> Void,
        onThinking: ([AIThinkingBlock]) -> Void,
        onTelemetry: (AITurnTelemetry) -> Void,
        onText: (String) -> Void
    ) async throws -> [AIToolCall] {
        let clock = ContinuousClock()
        let started = clock.now
        func open(maxTokens: Int?) async throws -> (URLSession.AsyncBytes, Int) {
            let request = try ProviderAPI.streamRequest(
                provider: provider,
                key: key,
                model: modelID,
                system: system,
                turns: turns,
                tools: tools,
                toolsLocked: toolsLocked,
                conversationID: conversationID,
                maxTokens: maxTokens,
                thinking: thinking,
                serviceTier: serviceTier,
                responseFormat: responseFormat
            )
            let (bytes, response) = try await session.bytes(for: request)
            return (bytes, try await ProviderAPI.ensureSuccess(response, body: bytes))
        }
        let bytes: URLSession.AsyncBytes, status: Int
        do {
            (bytes, status) = try await open(maxTokens: nil)
        } catch {
            // The provider allows a smaller reply than the model's maximum (an older model, or a key's remaining
            // credit): ask again at the number it gave.
            let unwrapped = (error as? RetriableHTTPError)?.error ?? error
            guard case AIError.http(let code, let message) = unwrapped, [400, 402].contains(code),
                  let allowed = ProviderAPI.allowedOutput(in: message)
            else { throw error }
            (bytes, status) = try await open(maxTokens: allowed)
        }
        let format = ProviderAPI.format(for: provider, model: modelID)

        var parser = SSEParser()
        var calls = ProviderAPI.CallCollector(closesOnNewSlot: format == .openAICompatible)
        var sawEvent = false
        var firstToken: ContinuousClock.Instant?
        var lastTelemetryEmit: ContinuousClock.Instant?
        var outputChars = 0
        var reportedOutputTokens: Int?
        // Kept so a 2xx reply that isn't an event stream (a JSON error, an HTML page) can still be explained.
        var head = Data()

        func emitTelemetry(force: Bool) {
            guard firstToken != nil || reportedOutputTokens != nil else { return }
            let now = clock.now
            if !force, let last = lastTelemetryEmit, last.duration(to: now) < .milliseconds(150) { return }
            lastTelemetryEmit = now
            onTelemetry(Self.makeTelemetry(started: started, firstToken: firstToken, outputChars: outputChars,
                                           reportedOutputTokens: reportedOutputTokens, now: now))
        }

        func handle(_ event: SSEEvent) throws -> ProviderAPI.Step {
            sawEvent = true
            return try ProviderAPI.handle(event, format: format) { piece in
                switch piece {
                case .text(let text):
                    if firstToken == nil, !text.isEmpty { firstToken = clock.now }
                    outputChars += text.count
                    onText(text)
                    emitTelemetry(force: false)
                case .usage(let outputTokens):
                    reportedOutputTokens = max(reportedOutputTokens ?? 0, outputTokens)
                default:
                    for call in calls.add(piece) { onCallReady(call) }
                }
            }
        }
        for try await byte in bytes {
            if head.count < 8192 { head.append(byte) }
            guard let event = parser.push(byte) else { continue }
            if try handle(event) == .stop {
                emitTelemetry(force: true)
                onThinking(calls.thinkingBlocks)
                return calls.calls
            }
        }
        if let event = parser.finish(), try handle(event) == .stop {
            emitTelemetry(force: true)
            onThinking(calls.thinkingBlocks)
            return calls.calls
        }
        if !sawEvent {
            if let message = ProviderAPI.errorMessage(from: head) {
                throw AIError.http(status: status, message: message)
            }
            throw AIError.badResponse("The reply was empty.")
        }
        emitTelemetry(force: true)
        onThinking(calls.thinkingBlocks)
        return calls.calls
    }

    static func makeTelemetry(
        started: ContinuousClock.Instant,
        firstToken: ContinuousClock.Instant?,
        outputChars: Int,
        reportedOutputTokens: Int?,
        now: ContinuousClock.Instant = ContinuousClock.now
    ) -> AITurnTelemetry {
        func milliseconds(_ duration: Duration) -> Double {
            let c = duration.components
            return max(0, Double(c.seconds) * 1_000 + Double(c.attoseconds) / 1e15)
        }
        let elapsedMs = Int(milliseconds(started.duration(to: now)).rounded())
        let ttftMs = firstToken.map { milliseconds(started.duration(to: $0)) }
        let estimated = reportedOutputTokens == nil
        let tokens = reportedOutputTokens ?? (outputChars > 0 ? max(1, (outputChars + 3) / 4) : 0)
        let decodeStart = firstToken ?? started
        let decodeSeconds = milliseconds(decodeStart.duration(to: now)) / 1_000
        let tps: Double? = tokens > 0 && decodeSeconds > 0.01 ? Double(tokens) / decodeSeconds : nil
        return AITurnTelemetry(ttftMs: ttftMs, elapsedMs: elapsedMs, outputTokens: tokens, tokensPerSec: tps, estimated: estimated)
    }
}
