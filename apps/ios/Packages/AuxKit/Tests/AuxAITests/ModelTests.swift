import Foundation
import Testing
@testable import AuxAI

@Suite("Model lists")
struct ModelTests {
    private func harness(_ provider: AIProviderKind, _ fixture: String) throws -> Harness {
        try Harness(provider, fixture: fixture, contentType: "application/json")
    }

    @Test func anthropicKeepsAPIOrder() async throws {
        let harness = try harness(.anthropic, "anthropic_models.json")
        let models = try await harness.service.models(for: .anthropic)
        #expect(models == ["claude-sonnet-4-5-20250929", "claude-opus-4-1-20250805", "claude-3-5-haiku-20241022"])
        let request = try #require(harness.requests.first)
        #expect(request.method == "GET")
        #expect(request.url?.absoluteString == "https://api.anthropic.com/v1/models?limit=1000")
        #expect(request.headers["anthropic-version"] == "2023-06-01")
        #expect(request.headers["x-api-key"] == harness.key)
    }

    @Test func openAIKeepsChatModelsNewestFirst() async throws {
        let harness = try harness(.openAI, "openai_models.json")
        let models = try await harness.service.models(for: .openAI)
        #expect(models == ["gpt-5-mini", "gpt-5", "gpt-4o", "gpt-4.1", "o4-mini", "o3", "chatgpt-4o-latest"])
        #expect(harness.requests.first?.url?.absoluteString == "https://api.openai.com/v1/models")
    }

    @Test func geminiStripsPrefixAndKeepsGeminiChatModels() async throws {
        let harness = try harness(.gemini, "gemini_models.json")
        let models = try await harness.service.models(for: .gemini)
        #expect(models == ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"])
        #expect(harness.requests.first?.url?.absoluteString == "https://generativelanguage.googleapis.com/v1beta/openai/models")
    }

    @Test func gatewayKeepsLanguageModelsGroupedByVendor() async throws {
        let harness = try harness(.aiGateway, "gateway_models.json")
        let models = try await harness.service.models(for: .aiGateway)
        #expect(models == ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-4", "openai/gpt-5", "google/gemini-2.5-flash", "xai/grok-4"])
    }

    @Test func listErrorsUseProviderMessage() async throws {
        let harness = try Harness(.openRouter, fixture: "openai_401.json", status: 401, contentType: "application/json")
        do {
            _ = try await harness.service.models(for: .openRouter)
            Issue.record("Expected an error")
        } catch let AIError.http(status, message) {
            #expect(status == 401)
            #expect(message.hasPrefix("Incorrect API key"))
        }
        #expect(harness.requests.first?.headers["X-Title"] == "Aux")
    }

    @Test func onDeviceAndMissingKey() async throws {
        let service = AIService(keys: InMemoryKeyStore())
        #expect(try await service.models(for: .onDevice) == ["apple-foundation"])
        await #expect(throws: AIError.missingKey(.openAI)) { _ = try await service.models(for: .openAI) }
    }

    @Test func suggestedAndDefaultModels() {
        for provider in AIProviderKind.allCases {
            #expect(!AIService.suggestedModels(for: provider).isEmpty)
            #expect(AIService.defaultModel(for: provider) == AIService.suggestedModels(for: provider)[0])
        }
        #expect(AIService.defaultModel(for: .onDevice) == AIModelChoice.onDevice.modelID)
        #expect(AIService.defaultModel(for: .anthropic) == "claude-sonnet-4-6")
    }

    @Test func everyChatModelIsListed() {
        let openAI = ["gpt-5", "gpt-5-pro", "gpt-5-codex", "codex-mini-latest", "o3-deep-research", "gpt-4o-search-preview", "gpt-3.5-turbo-instruct", "computer-use-preview", "gpt-image-1"]
            .map { AIService.ModelList.Model(id: $0) }
        let listed = AIService.filterAndSort(openAI, for: .openAI)
        #expect(Set(listed.map(\.id)) == ["gpt-5", "gpt-5-pro", "gpt-5-codex", "codex-mini-latest", "o3-deep-research", "gpt-4o-search-preview"])
        #expect(listed.first { $0.id == "gpt-5-codex" }?.supportsTools == true)
        let gemini = ["models/gemini-2.5-pro", "models/gemma-3-27b-it", "models/imagen-4.0-generate-001", "models/veo-3.0-generate-001", "models/aqa"]
            .map { AIService.ModelList.Model(id: $0) }
        let google = AIService.filterAndSort(gemini, for: .gemini)
        #expect(Set(google.map(\.id)) == ["gemini-2.5-pro", "gemma-3-27b-it"])
        // The Gemini list doesn't say which models take tools, so none is stripped of them.
        #expect(google.first { $0.id == "gemma-3-27b-it" }?.supportsTools == nil)
    }

    @Test func catalogLimitsSizeReplies() throws {
        let json = #"{"data":[{"id":"vendor/new-model","context_length":1000000,"top_provider":{"max_completion_tokens":100000},"supported_parameters":["tools"]},{"id":"other/plain","context_length":50000,"supported_parameters":["temperature"]},{"id":"other/quiet","tags":["vision"]}]}"#
        let list = try JSONDecoder().decode(AIService.ModelList.self, from: Data(json.utf8))
        let infos = AIService.filterAndSort(list.data, for: .openRouter)
        #expect(infos.first { $0.id == "vendor/new-model" }?.maxOutput == 100_000)
        ModelLimitsStore.remember(infos, provider: .openRouter)
        defer { for id in ["vendor/new-model", "other/plain", "other/quiet"] { ModelLimitsStore.set(nil, for: id, provider: .openRouter) } }
        #expect(ProviderAPI.outputLimit(for: "vendor/new-model", provider: .openRouter) == 100_000)
        #expect(ProviderAPI.contextWindow(for: "vendor/new-model", provider: .openRouter) == 1_000_000)
        #expect(ProviderAPI.contextWindow(for: "other/plain", provider: .openRouter) == 50_000)
        #expect(ProviderAPI.outputLimit(for: "other/plain", provider: .openRouter) == ProviderAPI.defaultOutputLimit)
        // The same id at another provider isn't described by OpenRouter's list.
        #expect(ProviderAPI.contextWindow(for: "vendor/new-model", provider: .aiGateway) == 128_000)

    }
}
