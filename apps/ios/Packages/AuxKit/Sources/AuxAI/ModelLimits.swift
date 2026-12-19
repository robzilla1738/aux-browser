import Foundation
import Synchronization

/// What one model reads and writes at most, as its provider's catalog states it. Budgets for pages, sources and
/// replies come from here first (`ProviderAPI.contextWindow`, `outputLimit`); a model the catalog hasn't described
/// falls back to its maker's published numbers, and only then to a default.
public struct ModelLimits: Codable, Sendable, Hashable {
    public var contextWindow: Int?
    public var maxOutput: Int?
    /// False when the catalog says the model takes no function tools (Gemma, OpenAI's search models).
    public var supportsTools: Bool?

    public init(contextWindow: Int? = nil, maxOutput: Int? = nil, supportsTools: Bool? = nil) {
        self.contextWindow = contextWindow
        self.maxOutput = maxOutput
        self.supportsTools = supportsTools
    }
}

/// Every model's limits seen in a catalog, kept across launches so a chat started before the picker opens still
/// gets its model's real numbers.
public enum ModelLimitsStore {
    static let defaultsKey = "aux.ai.modelLimits"
    private static let cache = Mutex<[String: ModelLimits]>(load())

    private static func load() -> [String: ModelLimits] {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey) else { return [:] }
        return (try? JSONDecoder().decode([String: ModelLimits].self, from: data)) ?? [:]
    }

    static func key(_ provider: AIProviderKind, _ model: String) -> String { "\(provider.rawValue)/\(model)" }

    /// What `provider`'s catalog said about `model`; the same id at another provider may differ.
    public static func limits(for model: String, provider: AIProviderKind?) -> ModelLimits? {
        guard let provider else { return nil }
        return cache.withLock { $0[key(provider, model)] }
    }

    static func remember(_ models: [AIModelInfo], provider: AIProviderKind) {
        let known = models.filter { $0.contextWindow != nil || $0.maxOutput != nil || $0.supportsTools != nil }
        guard !known.isEmpty else { return }
        let all = cache.withLock { cache -> [String: ModelLimits] in
            for model in known { cache[key(provider, model.id)] = ModelLimits(contextWindow: model.contextWindow, maxOutput: model.maxOutput, supportsTools: model.supportsTools) }
            return cache
        }
        if let data = try? JSONEncoder().encode(all) { UserDefaults.standard.set(data, forKey: defaultsKey) }
    }

    /// For tests: a model's limits as a catalog would state them.
    static func set(_ limits: ModelLimits?, for model: String, provider: AIProviderKind) {
        cache.withLock { $0[key(provider, model)] = limits }
    }
}

/// How much of a chat's window each kind of input gets, in UTF-8 bytes like the conversation budget, sized to the
/// model (`ProviderAPI`). `characters(_:of:)` turns a byte budget into a character count for one text, so a page in
/// Chinese or Japanese (three bytes a character) gets a third of the characters an English one does.
public enum ModelBudget {
    /// How many of `text`'s characters fit `bytes`, at that text's own bytes per character.
    public static func characters(_ bytes: Int, of text: String) -> Int {
        let utf8 = text.utf8.count
        guard utf8 > bytes, !text.isEmpty else { return max(bytes, text.count) }
        return max(1, Int(Double(bytes) * Double(text.count) / Double(utf8)))
    }

    /// Everything the conversation keeps.
    public static func context(for model: AIModelChoice) -> Int { ProviderAPI.contextBudget(for: model.modelID, provider: model.provider) }
    /// One page or document.
    public static func page(for model: AIModelChoice) -> Int { ProviderAPI.pageBudget(for: model.modelID, provider: model.provider) }
    /// A selection or a shared snippet.
    public static func selection(for model: AIModelChoice) -> Int { ProviderAPI.selectionBudget(for: model.modelID, provider: model.provider) }
    /// What a Mac chat takes in one message; the Mac's model fits it to its own window.
    public static let macMessage = ProviderAPI.macMessageCharacters
}
