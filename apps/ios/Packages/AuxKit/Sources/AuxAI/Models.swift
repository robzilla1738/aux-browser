import Foundation

/// A model a provider offers, with what the picker shows about it.
public struct AIModelInfo: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// Who makes it, for providers that resell many vendors (OpenRouter, AI Gateway).
    public var vendor: String?
    public var contextWindow: Int?
    /// The most it writes in one reply, when the provider says (OpenRouter's `max_completion_tokens`, the gateway's
    /// `max_tokens`).
    public var maxOutput: Int?
    /// nil when the provider doesn't say.
    public var supportsTools: Bool?
    public var released: Date?

    public init(id: String, name: String? = nil, vendor: String? = nil, contextWindow: Int? = nil, maxOutput: Int? = nil, supportsTools: Bool? = nil, released: Date? = nil) {
        self.id = id
        self.name = name?.isEmpty == false ? name! : id
        self.vendor = vendor
        self.contextWindow = contextWindow
        self.maxOutput = maxOutput
        self.supportsTools = supportsTools
        self.released = released
    }
}

extension AIService {
    /// Every chat model the key can use, newest first within each vendor. When this throws,
    /// offer `suggestedModels(for:)` instead.
    public func catalog(for provider: AIProviderKind) async throws -> [AIModelInfo] {
        if provider == .onDevice { return [AIModelInfo(id: AIModelChoice.onDevice.modelID, name: "Apple Intelligence")] }
        let candidates = try requireKeys(provider)
        var lastError: Error?
        for (index, key) in candidates.enumerated() {
            do {
                let (data, response) = try await session.data(for: ProviderAPI.modelsRequest(provider: provider, key: key))
                try ProviderAPI.ensureSuccess(response, data: data)
                guard let list = try? JSONDecoder().decode(ModelList.self, from: data) else {
                    throw AIError.badResponse("The model list couldn't be read.")
                }
                failover.markHealthy(key, for: provider)
                let models = Self.filterAndSort(list.data, for: provider)
                ModelLimitsStore.remember(models, provider: provider)
                return models
            } catch {
                lastError = error
                if let cooldown = AIKeyFailoverPool.failoverCooldown(for: error) {
                    failover.markFailed(key, for: provider, cooldown: cooldown)
                    if index + 1 < candidates.count {
                        try Task.checkCancellation()
                        continue
                    }
                }
                throw error
            }
        }
        throw lastError ?? AIError.missingKey(provider)
    }

    /// Model ids only, in catalog order.
    public func models(for provider: AIProviderKind) async throws -> [String] {
        try await catalog(for: provider).map(\.id)
    }

    /// Good picks when the provider can't list models. Any model id can still be typed in.
    public static func suggestedModels(for provider: AIProviderKind) -> [String] {
        switch provider {
        case .onDevice: [AIModelChoice.onDevice.modelID]
        case .anthropic: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"]
        case .openAI: ["gpt-5", "gpt-5-mini", "gpt-4.1"]
        case .gemini: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]
        case .xai: ["grok-4", "grok-3", "grok-3-mini"]
        case .openRouter: ["anthropic/claude-sonnet-4.6", "openai/gpt-5", "google/gemini-2.5-pro"]
        case .aiGateway: ["anthropic/claude-sonnet-4.6", "openai/gpt-5", "google/gemini-2.5-pro"]
        case .customOpenAI: ["llama3.3", "qwen2.5-coder", "gpt-4.1"]
        case .customAnthropic: ["claude-sonnet-4-6", "claude-opus-4-6"]
        }
    }

    /// Fast, cheap models suited to the agent's in-between steps.
    public static func suggestedStepModels(for provider: AIProviderKind) -> [String] {
        switch provider {
        case .onDevice, .customOpenAI, .customAnthropic: []
        case .anthropic: ["claude-haiku-4-5"]
        case .openAI: ["gpt-5-mini"]
        case .gemini: ["gemini-2.5-flash", "gemini-2.5-flash-lite"]
        case .xai: ["grok-3-mini"]
        case .openRouter, .aiGateway: ["anthropic/claude-haiku-4.5", "openai/gpt-5-mini", "google/gemini-2.5-flash"]
        }
    }

    public static func defaultModel(for provider: AIProviderKind) -> String {
        suggestedModels(for: provider)[0]
    }

    /// The union of the list shapes providers send; every field but `id` is optional.
    struct ModelList: Decodable {
        struct Model: Decodable {
            let id: String
            var type: String?
            var name: String?
            var ownedBy: String?
            var contextWindow: Int?
            var maxOutput: Int?
            var tags: [String]?
            var supportedParameters: [String]?
            var released: Date?

            enum CodingKeys: String, CodingKey {
                case id, type, name, tags, created, released
                case displayName = "display_name"
                case ownedBy = "owned_by"
                case contextWindow = "context_window"
                case contextLength = "context_length"
                case inputTokenLimit, outputTokenLimit
                case maxInputTokens = "max_input_tokens"
                case maxTokens = "max_tokens"
                case maxCompletionTokens = "max_completion_tokens"
                case topProvider = "top_provider"
                case supportedParameters = "supported_parameters"
                case createdAt = "created_at"
            }

            init(id: String, type: String? = nil) {
                self.id = id
                self.type = type
            }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                id = try c.decode(String.self, forKey: .id)
                type = try? c.decodeIfPresent(String.self, forKey: .type)
                name = (try? c.decodeIfPresent(String.self, forKey: .displayName)) ?? (try? c.decodeIfPresent(String.self, forKey: .name))
                ownedBy = try? c.decodeIfPresent(String.self, forKey: .ownedBy)
                contextWindow = (try? c.decodeIfPresent(Int.self, forKey: .contextWindow))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .contextLength))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .inputTokenLimit))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .maxInputTokens))
                let top = try? c.nestedContainer(keyedBy: CodingKeys.self, forKey: .topProvider)
                maxOutput = (try? top?.decodeIfPresent(Int.self, forKey: .maxCompletionTokens))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .maxCompletionTokens))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .maxTokens))
                    ?? (try? c.decodeIfPresent(Int.self, forKey: .outputTokenLimit))
                tags = try? c.decodeIfPresent([String].self, forKey: .tags)
                supportedParameters = try? c.decodeIfPresent([String].self, forKey: .supportedParameters)
                let seconds = (try? c.decodeIfPresent(Double.self, forKey: .released)) ?? (try? c.decodeIfPresent(Double.self, forKey: .created))
                if let seconds, seconds > 0 {
                    released = Date(timeIntervalSince1970: seconds)
                } else if let stamp = try? c.decodeIfPresent(String.self, forKey: .createdAt) {
                    released = try? Date(stamp, strategy: .iso8601)
                }
            }
        }
        let data: [Model]
    }

    static func filterAndSort(_ models: [ModelList.Model], for provider: AIProviderKind) -> [AIModelInfo] {
        switch provider {
        case .onDevice:
            return [AIModelInfo(id: AIModelChoice.onDevice.modelID, name: "Apple Intelligence")]
        case .anthropic, .customAnthropic:
            // Anthropic already lists newest first.
            return unique(models.map { AIModelInfo(id: $0.id, name: $0.name, vendor: provider == .anthropic ? "anthropic" : $0.ownedBy, contextWindow: $0.contextWindow, maxOutput: $0.maxOutput, supportsTools: true, released: $0.released) })
        case .xai:
            let kept = models.filter { !$0.id.lowercased().contains("image") && !$0.id.lowercased().contains("embed") }
            return unique(kept.map { AIModelInfo(id: $0.id, name: $0.name, vendor: "xai", contextWindow: $0.contextWindow, maxOutput: $0.maxOutput, supportsTools: true, released: $0.released) })
        case .customOpenAI:
            return unique(models.map { AIModelInfo(id: $0.id, name: $0.name, vendor: $0.ownedBy, contextWindow: $0.contextWindow, maxOutput: $0.maxOutput, supportsTools: nil, released: $0.released) })
        case .openAI:
            let kept = models.filter { model in
                let lower = model.id.lowercased()
                let chatFamily = lower.hasPrefix("gpt-") || lower.hasPrefix("o") || lower.hasPrefix("chatgpt") || lower.hasPrefix("codex")
                return chatFamily && !openAIExcluded.contains { lower.contains($0) }
            }
            let infos = kept.map { AIModelInfo(id: $0.id, vendor: "openai", contextWindow: $0.contextWindow, maxOutput: $0.maxOutput,
                                               supportsTools: true, released: $0.released) }
            return sorted(infos, familyOrder: ["gpt-", "o", "codex-", "chatgpt-"], byDate: false)
        case .gemini:
            let infos = models.compactMap { model -> AIModelInfo? in
                let id = model.id.hasPrefix("models/") ? String(model.id.dropFirst("models/".count)) : model.id
                guard !geminiExcluded.contains(where: { id.contains($0) }) else { return nil }
                // The list doesn't say which take tools; Gemma and the others get them until the API says otherwise.
                return AIModelInfo(id: id, name: model.name, vendor: "google", contextWindow: model.contextWindow, maxOutput: model.maxOutput, supportsTools: nil, released: model.released)
            }
            return sorted(infos, familyOrder: [], byDate: false)
        case .openRouter, .aiGateway:
            let infos = models.compactMap { model -> AIModelInfo? in
                guard model.type == nil || model.type == "language" else { return nil }
                // Batch variants can't stream.
                guard !model.id.hasSuffix("-batch") else { return nil }
                let vendor = model.id.firstIndex(of: "/").map { String(model.id[..<$0]) } ?? model.ownedBy
                // OpenRouter lists every parameter a model takes, so a list without "tools" says no; the gateway's tags
                // only ever say yes, so a missing tag says nothing.
                let tools: Bool? = if let parameters = model.supportedParameters { parameters.contains("tools") }
                    else if model.tags?.contains("tool-use") == true { true }
                    else { nil }
                return AIModelInfo(id: model.id, name: displayName(model.name, vendor: vendor), vendor: vendor, contextWindow: model.contextWindow, maxOutput: model.maxOutput, supportsTools: tools, released: model.released)
            }
            return sorted(infos, familyOrder: vendorOrder, byDate: true)
        }
    }

    /// The vendors most people look for, in the order the picker lists them.
    static let vendorOrder = ["anthropic", "openai", "google", "xai", "meta", "mistral", "deepseek"]

    /// OpenRouter names models "Vendor: Model"; the picker already groups by vendor.
    private static func displayName(_ name: String?, vendor: String?) -> String? {
        guard let name, let colon = name.firstIndex(of: ":"), name.distance(from: name.startIndex, to: colon) < 24 else { return name }
        return name[name.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }

    /// Models that don't chat at all: pictures, speech, embeddings, moderation, the legacy completion models, and
    /// computer-use, which needs a screen tool. The pro, Codex and deep research models go through the Responses API
    /// (`ProviderAPI.usesResponses`), and the search models chat without function tools.
    private static let openAIExcluded = [
        "image", "tts", "transcribe", "realtime", "audio", "embedding", "moderation", "instruct", "computer-use",
    ]

    /// The Gemini API's models that don't chat: embeddings, speech, pictures, video, live audio and attributed answers.
    private static let geminiExcluded = ["embedding", "tts", "image", "imagen", "veo", "live", "native-audio", "aqa"]

    /// Groups models by family (vendor before "/", else the text before the first digit), orders families
    /// by `familyOrder` then alphabetically, and puts the newest first within a family: by release date
    /// when the provider gives one and `byDate` is set, otherwise by version number.
    static func sorted(_ models: [AIModelInfo], familyOrder: [String], byDate: Bool) -> [AIModelInfo] {
        func family(_ id: String) -> String {
            if let slash = id.firstIndex(of: "/") { return String(id[..<slash]) }
            return String(id.prefix { !$0.isNumber })
        }
        func rank(_ family: String) -> Int { familyOrder.firstIndex(of: family) ?? familyOrder.count }
        return unique(models).sorted { a, b in
            let familyA = family(a.id), familyB = family(b.id)
            if familyA != familyB {
                return rank(familyA) != rank(familyB) ? rank(familyA) < rank(familyB) : familyA < familyB
            }
            if byDate, let dateA = a.released, let dateB = b.released, dateA != dateB {
                return dateA > dateB
            }
            return a.id.compare(b.id, options: [.numeric, .caseInsensitive]) == .orderedDescending
        }
    }

    private static func unique(_ models: [AIModelInfo]) -> [AIModelInfo] {
        var seen = Set<String>()
        return models.filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }
}
