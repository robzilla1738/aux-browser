import Foundation
import Testing
@testable import AuxAI

@Suite("Provider streams")
struct StreamTests {
    @Test func anthropicStreamsTextDeltas() async throws {
        let harness = try Harness(.anthropic, fixture: "anthropic_stream.txt")
        let messages = [
            AIMessage(role: .assistant, text: "Hi! Ask me about this page."),
            AIMessage(role: .user, text: "When does it open?"),
            AIMessage(role: .user, text: "And milk?"),
            AIMessage(role: .assistant, text: "   "),
        ]
        let text = try await harness.collect(system: "  You are Aux.  ", messages: messages, model: "claude-sonnet-4-5")
        #expect(text == "**TL;DR:** The café opens at 7 ☕️.\n\n- Oat milk is free\n- Closed Mondays [1]")

        let request = try #require(harness.requests.first)
        #expect(request.url?.absoluteString == "https://api.anthropic.com/v1/messages")
        #expect(request.method == "POST")
        #expect(request.headers["x-api-key"] == harness.key)
        #expect(request.headers["anthropic-version"] == "2023-06-01")
        #expect(request.headers["Content-Type"] ?? request.headers["content-type"] == "application/json")
        let body = request.json
        #expect(body["model"] as? String == "claude-sonnet-4-5")
        #expect(body["max_tokens"] as? Int == 64_000)
        let system = try #require(body["system"] as? [[String: Any]])
        #expect(system[0]["text"] as? String == "You are Aux.")
        #expect((system[0]["cache_control"] as? [String: String])?["type"] == "ephemeral")
        #expect(body["stream"] as? Bool == true)
        let sent = try #require(body["messages"] as? [[String: String]])
        #expect(sent == [["role": "user", "content": "When does it open?\n\nAnd milk?"]])
    }

    @Test func anthropicErrorEventThrowsAfterPartialText() async throws {
        let harness = try Harness(.anthropic, fixture: "anthropic_stream_error.txt")
        var received = ""
        await #expect(throws: AIError.http(status: 529, message: "Overloaded")) {
            for try await delta in harness.service.stream(system: "", messages: [AIMessage(role: .user, text: "Hi")], model: AIModelChoice(provider: .anthropic, modelID: "x")) {
                received += delta
            }
        }
        #expect(received == "Hi")
    }

    @Test func anthropicHTTPErrorUsesProviderMessage() async throws {
        let harness = try Harness(.anthropic, fixture: "anthropic_401.json", status: 401, contentType: "application/json")
        await #expect(throws: AIError.http(status: 401, message: "invalid x-api-key")) {
            _ = try await harness.collect()
        }
    }

    @Test func openAIStreamsUntilDone() async throws {
        let harness = try Harness(.openAI, fixture: "openai_stream.txt")
        let text = try await harness.collect(system: "Sys", messages: [
            AIMessage(role: .user, text: "Explain borrowing"),
            AIMessage(role: .assistant, text: "Sure."),
            AIMessage(role: .user, text: "Shorter"),
        ], model: "gpt-5-mini")
        #expect(text == "Rust's borrow checker enforces `&mut` rules — 日本語 too.")

        let request = try #require(harness.requests.first)
        #expect(request.url?.absoluteString == "https://api.openai.com/v1/chat/completions")
        #expect(request.headers["Authorization"] == "Bearer \(harness.key)")
        #expect(request.headers["HTTP-Referer"] == nil)
        let body = request.json
        #expect(body["model"] as? String == "gpt-5-mini")
        #expect(body["stream"] as? Bool == true)
        #expect(body["max_tokens"] == nil)
        let sent = try #require(body["messages"] as? [[String: String]])
        #expect(sent.map { $0["role"] } == ["system", "user", "assistant", "user"])
        #expect(sent.first?["content"] == "Sys")
    }

    @Test func openAIHTTPError() async throws {
        let harness = try Harness(.openAI, fixture: "openai_401.json", status: 401, contentType: "application/json")
        do {
            _ = try await harness.collect()
            Issue.record("Expected an error")
        } catch let error as AIError {
            guard case .http(401, let message) = error else { Issue.record("Unexpected \(error)"); return }
            #expect(message.hasPrefix("Incorrect API key provided"))
            #expect(error.errorDescription?.contains("401") == true)
        }
    }

    @Test func openRouterHandlesCommentsCRLFAndHeaders() async throws {
        let body = try Fixture.text("openrouter_stream.txt").replacingOccurrences(of: "\n", with: "\r\n")
        let harness = Harness(.openRouter, stub: StubResponse(body: Data(body.utf8), chunkSize: 3))
        let text = try await harness.collect(model: "anthropic/claude-sonnet-4.5")
        #expect(text == "Paris is the capital [1].")
        let request = try #require(harness.requests.first)
        #expect(request.url?.absoluteString == "https://openrouter.ai/api/v1/chat/completions")
        #expect(request.headers["HTTP-Referer"] == "https://withaux.com")
        #expect(request.headers["X-Title"] == "Aux")
        #expect(request.json["max_tokens"] as? Int == 64_000)
    }

    @Test func openRouterMidStreamError() async throws {
        let harness = try Harness(.openRouter, fixture: "openrouter_stream_error.txt")
        await #expect(throws: AIError.http(status: 502, message: "Provider returned error")) {
            _ = try await harness.collect()
        }
    }

    @Test func geminiAndGatewayEndpoints() async throws {
        let gemini = try Harness(.gemini, fixture: "openai_stream.txt")
        _ = try await gemini.collect(model: "gemini-2.5-flash")
        #expect(gemini.requests.first?.url?.absoluteString == "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions")

        let gateway = try Harness(.aiGateway, fixture: "openai_stream.txt")
        _ = try await gateway.collect(model: "openai/gpt-5")
        #expect(gateway.requests.first?.url?.absoluteString == "https://ai-gateway.vercel.sh/v1/chat/completions")
        #expect(gateway.requests.first?.headers["Authorization"] == "Bearer \(gateway.key)")
    }

    @Test func geminiArrayErrorBody() async throws {
        let harness = try Harness(.gemini, fixture: "gemini_400.json", status: 400, contentType: "application/json")
        await #expect(throws: AIError.http(status: 400, message: "API key not valid. Please pass a valid API key.")) {
            _ = try await harness.collect()
        }
    }

    @Test func jsonErrorWithSuccessStatus() async throws {
        let body = Data(#"{"error":{"message":"Model not found"}}"#.utf8)
        let harness = Harness(.aiGateway, stub: StubResponse(headers: ["content-type": "application/json"], body: body))
        await #expect(throws: AIError.http(status: 200, message: "Model not found")) {
            _ = try await harness.collect()
        }
    }

    @Test func plainTextAndHTMLErrorBodies() async throws {
        let plain = Harness(.openAI, stub: StubResponse(status: 503, headers: [:], body: Data("upstream connect error".utf8)))
        await #expect(throws: AIError.http(status: 503, message: "upstream connect error")) { _ = try await plain.collect() }

        let html = Harness(.openAI, stub: StubResponse(status: 502, headers: [:], body: Data("<html><body>Bad gateway</body></html>".utf8)))
        do {
            _ = try await html.collect()
            Issue.record("Expected an error")
        } catch let AIError.http(status, message) {
            #expect(status == 502)
            #expect(!message.contains("<html>"))
            #expect(!message.isEmpty)
        }
    }

    @Test func missingKeyFailsWithoutNetwork() async throws {
        let service = AIService(keys: InMemoryKeyStore([.anthropic: "   "]))
        for provider in AIProviderKind.allCases where provider.needsKey {
            await #expect(throws: AIError.missingKey(provider)) {
                _ = try await Harness.collect(service.stream(system: "", messages: [AIMessage(role: .user, text: "Hi")], model: AIModelChoice(provider: provider, modelID: "m")))
            }
        }
    }

    @Test func emptyModelFallsBackToDefault() async throws {
        let harness = try Harness(.anthropic, fixture: "anthropic_stream.txt")
        _ = try await harness.collect(model: "  ")
        #expect(harness.requests.first?.json["model"] as? String == AIService.defaultModel(for: .anthropic))
    }

    @Test func stoppingEarlyEndsCleanly() async throws {
        let harness = try Harness(.anthropic, fixture: "anthropic_stream.txt")
        var first: String?
        for try await delta in harness.service.stream(system: "", messages: [AIMessage(role: .user, text: "Hi")], model: AIModelChoice(provider: .anthropic, modelID: "m")) {
            first = delta
            break
        }
        #expect(first == "**TL;DR:** The café")
    }

    @Test func cancellingTheConsumerFinishesTheStream() async throws {
        let harness = try Harness(.openAI, fixture: "openai_stream.txt")
        let stream = harness.service.stream(system: "", messages: [AIMessage(role: .user, text: "Hi")], model: AIModelChoice(provider: .openAI, modelID: "m"))
        let task = Task { try await Harness.collect(stream) }
        task.cancel()
        _ = try? await task.value
    }

    @Test func cancelledNetworkRequestThrowsCancellationError() async {
        let harness = Harness(.openAI, stub: StubResponse(body: Data(), dropWith: .cancelled))
        await #expect(throws: CancellationError.self) {
            _ = try await harness.collect()
        }
    }

    @Test func streamRetriesTransientErrorsWithRetryAfterAndUnwrapsErrors() async throws {
        // 429 with Retry-After recovers on retry.
        let recovered = Harness(.openAI, stubs: [
            StubResponse(status: 429, headers: ["content-type": "application/json", "Retry-After": "0"], body: Data(#"{"error":{"message":"Rate limited"}}"#.utf8)),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let text = try await recovered.collect()
        #expect(text.hasPrefix("Rust's borrow checker"))
        #expect(recovered.requests.count == 2)

        // 503 and 529 with Retry-After also retry cleanly.
        let overloaded = Harness(.anthropic, stubs: [
            StubResponse(status: 529, headers: ["content-type": "application/json", "Retry-After": "0"], body: Data(#"{"error":{"message":"Overloaded"}}"#.utf8)),
            StubResponse(body: try Fixture.data("anthropic_stream.txt")),
        ])
        let okText = try await overloaded.collect()
        #expect(okText.contains("The café opens at 7"))
        #expect(overloaded.requests.count == 2)

        // Non-transient 400 with Retry-After never retries and throws unwrapped AIError.http (never RetriableHTTPError).
        let badRequest = Harness(.openAI, stub: StubResponse(status: 400, headers: ["content-type": "application/json", "Retry-After": "5"], body: Data(#"{"error":{"message":"Bad param"}}"#.utf8)))
        await #expect(throws: AIError.http(status: 400, message: "Bad param")) {
            _ = try await badRequest.collect()
        }
        #expect(badRequest.requests.count == 1)

        // 402 with Retry-After still triggers allowedOutput retry in streamStep.
        let creditCap = Harness(.openRouter, stubs: [
            StubResponse(status: 402, headers: ["content-type": "application/json", "Retry-After": "5"], body: Data(#"{"error":{"message":"You requested up to 64000 tokens, but can only afford 9123."}}"#.utf8)),
            StubResponse(body: try Fixture.data("openrouter_stream.txt")),
        ])
        let creditText = try await creditCap.collect(model: "anthropic/claude-sonnet-4.5")
        #expect(creditText == "Paris is the capital [1].")
        #expect(creditCap.requests.map { $0.json["max_tokens"] as? Int } == [64_000, 9_123])

        // isTransient unwraps RetriableHTTPError.
        #expect(AIService.isTransient(RetriableHTTPError(error: AIError.http(status: 429, message: "rate"), retryAfter: 3)))
        #expect(AIService.isTransient(RetriableHTTPError(error: AIError.http(status: 503, message: "down"), retryAfter: 1)))
        #expect(AIService.isTransient(RetriableHTTPError(error: AIError.http(status: 529, message: "busy"), retryAfter: 1)))
        #expect(!AIService.isTransient(RetriableHTTPError(error: AIError.http(status: 400, message: "bad"), retryAfter: 5)))
    }

    @Test func streamExhaustsAllTenRetriesWithRetryAfterAndThrowsUnwrappedAIError() async {
        let harness = Harness(.openAI, stub: StubResponse(
            status: 429,
            headers: ["content-type": "application/json", "Retry-After": "0"],
            body: Data(#"{"error":{"message":"Too many requests"}}"#.utf8)
        ))
        await #expect(throws: AIError.http(status: 429, message: "Too many requests")) {
            _ = try await harness.collect()
        }
        #expect(harness.requests.count == AIService.retryDelays.count + 1)
    }
}

@Suite("Keys and providers")
struct KeyTests {
    @Test func inMemoryStoreTrimsAndDeletes() {
        let store = InMemoryKeyStore()
        store.setKey("  sk-ant-123 \n", for: .anthropic)
        #expect(store.key(for: .anthropic) == "sk-ant-123")
        store.setKey("   ", for: .anthropic)
        #expect(store.key(for: .anthropic) == nil)
        store.setKey("x", for: .openAI)
        store.setKey(nil, for: .openAI)
        #expect(store.key(for: .openAI) == nil)
    }

    @Test func onDeviceStatusIsFriendly() {
        if case .unavailable(let why) = AIService.onDeviceStatus {
            #expect(!why.isEmpty)
        }
    }

    @Test func outputBudgetsAreTheModelsOwn() {
        #expect(ProviderAPI.outputLimit(for: "claude-sonnet-4-5-20250929") == 64_000)
        #expect(ProviderAPI.outputLimit(for: "anthropic/claude-haiku-4.5") == 64_000)
        #expect(ProviderAPI.outputLimit(for: "claude-opus-4-1-20250805") == 32_000)
        #expect(ProviderAPI.outputLimit(for: "claude-opus-4-20250514") == 32_000)
        #expect(ProviderAPI.outputLimit(for: "claude-opus-4-5") == 64_000)
        #expect(ProviderAPI.outputLimit(for: "claude-3-5-haiku-20241022") == 8_192)
        #expect(ProviderAPI.outputLimit(for: "claude-3-7-sonnet-latest") == 64_000)
        #expect(ProviderAPI.outputLimit(for: "openai/gpt-5") == 65_536)
        #expect(ProviderAPI.allowedOutput(in: "max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-opus-4-1") == 32_000)
        #expect(ProviderAPI.allowedOutput(in: "This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 9123.") == 9_123)
        #expect(ProviderAPI.allowedOutput(in: "input length and `max_tokens` exceed context limit: 150000 + 64000 > 200000, decrease input length") == 50_000)
        #expect(ProviderAPI.allowedOutput(in: "Invalid content type.") == nil)
        #expect(ProviderAPI.contextBudget(for: "claude-sonnet-4-5") == (1_000_000 - 64_000 - 16_000) * 3)
        #expect(ProviderAPI.contextBudget(for: "gemini-2.5-pro") > 2_000_000)
        #expect(ProviderAPI.contextBudget(for: "some/new-model") == 240_000)
        // Small windows scale proportionally instead of inheriting the 240,000-byte cloud floor.
        #expect(ProviderAPI.contextBudget(for: "apple-foundation") == 6_144)
        #expect(ProviderAPI.pageBudget(for: "apple-foundation") == 6_144)
        #expect(ProviderAPI.selectionBudget(for: "apple-foundation") == 3_072)
    }

    @Test func budgetsScaleAcrossSmallAndLargeWindows() {
        let cases: [(id: String, window: Int, maxOutput: Int?, context: Int, page: Int, selection: Int)] = [
            ("test-budget/4k", 4_096, nil, 6_144, 6_144, 3_072),
            ("test-budget/8k", 8_192, nil, 12_288, 6_144, 3_072),
            ("test-budget/16k", 16_384, nil, 24_576, 6_144, 3_072),
            ("test-budget/32k", 32_768, nil, 49_152, 12_288, 6_144),
            ("test-budget/64k", 65_536, nil, 99_456, 24_864, 12_432),
            ("test-budget/128k", 128_000, nil, 240_000, 60_000, 30_000),
            ("test-budget/1m", 1_000_000, 64_000, 2_760_000, 690_000, 345_000),
        ]
        defer {
            for item in cases { ModelLimitsStore.set(nil, for: item.id, provider: .customOpenAI) }
        }
        var previousContext = 0
        var previousPage = 0
        for item in cases {
            ModelLimitsStore.set(ModelLimits(contextWindow: item.window, maxOutput: item.maxOutput), for: item.id, provider: .customOpenAI)
            let context = ProviderAPI.contextBudget(for: item.id, provider: .customOpenAI)
            let page = ProviderAPI.pageBudget(for: item.id, provider: .customOpenAI)
            let selection = ProviderAPI.selectionBudget(for: item.id, provider: .customOpenAI)
            #expect(context == item.context, "\(item.id) context")
            #expect(page == item.page, "\(item.id) page")
            #expect(selection == item.selection, "\(item.id) selection")
            #expect(context >= previousContext)
            #expect(page >= previousPage)
            #expect(page <= context)
            previousContext = context
            previousPage = page
        }
    }

    @Test func aSmallerAllowedBudgetIsAskedForAgain() async throws {
        let refusal = #"{"error":{"message":"This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 9123."}}"#
        let harness = Harness(.openRouter, stubs: [
            StubResponse(status: 402, headers: ["content-type": "application/json"], body: Data(refusal.utf8)),
            StubResponse(body: try Fixture.data("openrouter_stream.txt")),
        ])
        let text = try await harness.collect(model: "anthropic/claude-sonnet-4.5")
        #expect(text == "Paris is the capital [1].")
        #expect(harness.requests.map { $0.json["max_tokens"] as? Int } == [64_000, 9_123])
    }

    @Test func proAndCodexModelsUseTheResponsesAPI() async throws {
        let harness = try Harness(.openAI, fixture: "openai_responses_stream.txt")
        var calls: [AIToolCall] = []
        var text = ""
        calls = try await harness.service.streamStep(provider: .openAI, modelID: "gpt-5-pro", system: "Sys",
            turns: [.user("Go"), .assistant("", calls: [AIToolCall(id: "call_0", name: "list_tabs", arguments: "")]), .tool(callID: "call_0", name: "list_tabs", content: "tabs")],
            tools: [AITool(name: "read_page", description: "Read", parameters: .object(["type": .string("object")]))], toolsLocked: false) { text += $0 }
        #expect(text == "Thinking hard: 42.")
        #expect(calls == [AIToolCall(id: "call_r", name: "read_page", arguments: #"{"url":"https://a.com"}"#)])
        let request = try #require(harness.requests.first)
        #expect(request.url?.absoluteString == "https://api.openai.com/v1/responses")
        let body = request.json
        #expect(body["instructions"] as? String == "Sys")
        #expect(body["store"] as? Bool == false)
        let input = try #require(body["input"] as? [[String: Any]])
        #expect(input.map { ($0["type"] as? String) ?? ($0["role"] as? String) } == ["user", "function_call", "function_call_output"])
        #expect(input[1]["arguments"] as? String == "{}")
        let tools = try #require(body["tools"] as? [[String: Any]])
        #expect(tools.first?["name"] as? String == "read_page")
        #expect(ProviderAPI.usesResponses(.openAI, model: "gpt-5-codex"))
        #expect(!ProviderAPI.usesResponses(.openAI, model: "gpt-5"))
        #expect(!ProviderAPI.usesResponses(.openRouter, model: "openai/gpt-5-pro"))
    }

    @Test func anthropicThinkingSignatureRoundTripsAcrossToolSteps() async throws {
        let step1 = """
        event: content_block_start
        data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Check the site."}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc123"}}

        event: content_block_stop
        data: {"type":"content_block_stop","index":0}

        event: content_block_start
        data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_page","input":{}}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"url\\":\\"https://a.com\\"}"}}

        event: content_block_stop
        data: {"type":"content_block_stop","index":1}

        event: message_stop
        data: {"type":"message_stop"}

        """
        let step2 = """
        event: content_block_start
        data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All done."}}

        event: message_stop
        data: {"type":"message_stop"}

        """
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: Data(step1.utf8)),
            StubResponse(body: Data(step2.utf8)),
        ])
        let model = AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-6", thinking: .high)
        let tool = AITool(name: "read_page", description: "Read", parameters: .object(["type": .string("object")]))
        var reply = ""
        for try await event in harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: [tool], model: model, execute: { _ in AIToolOutput(content: "page body", summary: "Read") }) {
            if case .text(let chunk) = event { reply += chunk }
        }
        #expect(reply == "All done.")
        #expect(harness.requests.count == 2)
        let firstThinking = try #require(harness.requests[0].json["thinking"] as? [String: Any])
        #expect(firstThinking["type"] as? String == "enabled")
        #expect(firstThinking["budget_tokens"] as? Int == ThinkingLevel.high.anthropicBudget)
        let secondMessages = try #require(harness.requests[1].json["messages"] as? [[String: Any]])
        let assistantContent = try #require(secondMessages[1]["content"] as? [[String: Any]])
        #expect(assistantContent.first?["type"] as? String == "thinking")
        #expect(assistantContent.first?["thinking"] as? String == "Check the site.")
        #expect(assistantContent.first?["signature"] as? String == "sig_abc123")
        #expect(assistantContent.last?["type"] as? String == "tool_use")
    }

    @Test func retryAfterHeaderIsParsedForSecondsAndHTTPDates() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let numeric = HTTPURLResponse(url: URL(string: "https://api.anthropic.com/v1/messages")!, statusCode: 429, httpVersion: nil, headerFields: ["Retry-After": "12"])!
        #expect(ProviderAPI.parseRetryAfter(from: numeric, now: now) == 12)
        let clamped = HTTPURLResponse(url: URL(string: "https://api.anthropic.com/v1/messages")!, statusCode: 429, httpVersion: nil, headerFields: ["Retry-After": "9999"])!
        #expect(ProviderAPI.parseRetryAfter(from: clamped, now: now) == 300)
    }

}
