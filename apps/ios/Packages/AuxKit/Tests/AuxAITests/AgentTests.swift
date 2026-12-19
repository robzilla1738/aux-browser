import AuxCore
import Foundation
import Synchronization
import Testing
@testable import AuxAI

@Suite("Agent with tools")
struct AgentTests {
    static let tools = [
        AITool(name: "search_web", description: "Search", parameters: .schema(["query": .property("string", "What to search for")], required: ["query"])),
        AITool(name: "read_page", description: "Read", parameters: .schema(["url": .property("string", "Page URL")], required: ["url"])),
        AITool(name: "list_tabs", description: "Tabs"),
    ]

    static let anthropicAnswer = """
    event: content_block_delta
    data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Try Ivan [1]."}}

    event: message_stop
    data: {"type":"message_stop"}


    """

    private func run(_ harness: Harness, maxSteps: Int = 8) async throws -> (text: String, events: [AIAgentEvent], calls: [AIToolCall]) {
        let seen = Mutex<[AIToolCall]>([])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Find ramen")], tools: Self.tools, model: AIModelChoice(provider: harness.provider, modelID: "m"), maxSteps: maxSteps) { call in
            seen.withLock { $0.append(call) }
            return AIToolOutput(content: "result for \(call.name)", summary: "Did \(call.name)")
        }
        var text = ""
        var events: [AIAgentEvent] = []
        for try await event in stream {
            events.append(event)
            if case .text(let delta) = event { text += delta }
        }
        return (text, events, seen.withLock { $0 })
    }

    @Test func droppedConnectionRetriesTheStep() async throws {
        let partial = """
        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Half an ans"}}


        """
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: try Fixture.data("anthropic_tool_stream.txt")),
            StubResponse(body: Data(partial.utf8), dropWith: .networkConnectionLost),
            StubResponse(body: Data(Self.anthropicAnswer.utf8)),
        ])
        let result = try await run(harness)
        #expect(result.calls.map(\.name) == ["search_web"])
        #expect(harness.requests.count == 3)
        // Whatever partial text arrived before the drop is withdrawn by a `.retrying`.
        let kept = result.events[(result.events.lastIndex(of: .retrying) ?? 0)...]
        let answer = kept.compactMap { if case .text(let delta) = $0 { delta } else { nil } }.joined()
        #expect(answer.hasSuffix("Try Ivan [1]."))
        #expect(!answer.contains("Half"))
    }

    @Test func anthropicCallsToolThenAnswers() async throws {
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: try Fixture.data("anthropic_tool_stream.txt")),
            StubResponse(body: Data(Self.anthropicAnswer.utf8)),
        ])
        let result = try await run(harness)
        #expect(result.calls == [AIToolCall(id: "toolu_01", name: "search_web", arguments: #"{"query": "best ramen"}"#)])
        #expect(result.calls.first?.input["query"]?.string == "best ramen")
        #expect(result.text == "Let me look.Try Ivan [1].")
        #expect(result.events.contains(.toolFinished(result.calls[0], AIToolOutput(content: "result for search_web", summary: "Did search_web"))))

        #expect(harness.requests.count == 2)
        let first = harness.requests[0].json
        let tools = try #require(first["tools"] as? [[String: Any]])
        #expect(tools.map { $0["name"] as? String } == ["search_web", "read_page", "list_tabs"])
        #expect((tools[0]["input_schema"] as? [String: Any])?["required"] as? [String] == ["query"])
        #expect(first["tool_choice"] == nil)

        let second = try #require(harness.requests[1].json["messages"] as? [[String: Any]])
        #expect(second.map { $0["role"] as? String } == ["user", "assistant", "user"])
        let assistant = try #require(second[1]["content"] as? [[String: Any]])
        #expect(assistant.map { $0["type"] as? String } == ["text", "tool_use"])
        #expect((assistant[1]["input"] as? [String: Any])?["query"] as? String == "best ramen")
        let results = try #require(second[2]["content"] as? [[String: Any]])
        #expect(results.first?["type"] as? String == "tool_result")
        #expect(results.first?["tool_use_id"] as? String == "toolu_01")
        #expect(results.first?["content"] as? String == "result for search_web")
    }

    @Test func openAIRunsParallelCallsThenAnswers() async throws {
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: try Fixture.data("openai_tool_stream.txt")),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let result = try await run(harness)
        #expect(Set(result.calls.map(\.name)) == ["read_page", "list_tabs"])
        #expect(result.calls.first { $0.name == "read_page" }?.input["url"]?.string == "https://a.com")
        #expect(result.text == "Rust's borrow checker enforces `&mut` rules — 日本語 too.")

        let first = harness.requests[0].json
        let tools = try #require(first["tools"] as? [[String: Any]])
        #expect(tools.first?["type"] as? String == "function")
        let second = try #require(harness.requests[1].json["messages"] as? [[String: Any]])
        #expect(second.map { $0["role"] as? String } == ["system", "user", "assistant", "tool", "tool"])
        let calls = try #require(second[2]["tool_calls"] as? [[String: Any]])
        #expect(calls.map { $0["id"] as? String } == ["call_a", "call_b"])
        #expect(second[3]["tool_call_id"] as? String == "call_a")
        #expect(second[4]["content"] as? String == "result for list_tabs")
    }

    @Test func lastStepLocksToolsAndStops() async throws {
        let harness = Harness(.openAI, stubs: [StubResponse(body: try Fixture.data("openai_tool_stream.txt"))])
        let result = try await run(harness, maxSteps: 1)
        #expect(harness.requests.first?.json["tool_choice"] as? String == "none")
        #expect(result.calls.isEmpty)
        #expect(harness.requests.count == 1)
    }

    @Test func reachingTheStepLimitSaysSo() async throws {
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: try Fixture.data("openai_tool_stream.txt")),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let result = try await run(harness, maxSteps: 2)
        #expect(result.events.contains(.stepLimitReached))
        let finished = Harness(.openAI, stubs: [StubResponse(body: try Fixture.data("openai_stream.txt"))])
        #expect(try await !run(finished).events.contains(.stepLimitReached))
    }

    @Test func modelWithoutToolsFallsBackToText() async throws {
        let harness = Harness(.aiGateway, stubs: [
            StubResponse(status: 400, headers: ["content-type": "application/json"], body: Data(#"{"error":{"message":"This model does not support tools"}}"#.utf8)),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let result = try await run(harness)
        #expect(result.text.hasPrefix("Rust's borrow checker"))
        #expect(harness.requests.count == 2)
        #expect(harness.requests[1].json["tools"] == nil)
    }

    @Test func theCacheableFinalTurnUsesAnthropicContentBlocks() throws {
        let request = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "m", system: "", turns: [
            .assistant("Hi there"), .user("One"), .user("Two"),
        ], tools: [], toolsLocked: false, conversationID: "chat")
        let body = (try JSONSerialization.jsonObject(with: request.httpBody!)) as? [String: Any]
        let messages = try #require(body?["messages"] as? [[String: Any]])
        let blocks = try #require(messages.first?["content"] as? [[String: Any]])
        #expect(blocks.count == 1)
        #expect(blocks[0]["type"] as? String == "text")
        #expect(blocks[0]["text"] as? String == "One\n\nTwo")
        #expect((blocks[0]["cache_control"] as? [String: String])?["type"] == "ephemeral")
        #expect(body?["tools"] == nil)
    }

    @Test func callCollectorKeepsOrderAndFillsIDs() {
        var collector = ProviderAPI.CallCollector()
        collector.add(.toolStart(index: 3, id: nil, name: "b"))
        collector.add(.toolStart(index: 1, id: "x", name: "a"))
        collector.add(.toolArguments(index: 1, "{\"q\":"))
        collector.add(.toolArguments(index: 1, "1}"))
        collector.add(.toolStart(index: 1, id: nil, name: "a"))
        let calls = collector.calls
        #expect(calls.map(\.name) == ["b", "a"])
        #expect(calls[1].id == "x")
        #expect(calls[1].input["q"]?.int == 1)
        #expect(calls[0].id.hasPrefix("call_3_"))
    }

    @Test func serialToolsRunInOrderOneAtATime() async throws {
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: try Fixture.data("openai_tool_stream.txt")),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m"), serialTools: ["read_page"]) { call in
            AIToolOutput(content: "ok", summary: call.name)
        }
        var order: [String] = []
        for try await event in stream {
            switch event {
            case .toolStarted(let call): order.append("start \(call.name)")
            case .toolFinished(let call, _): order.append("end \(call.name)")
            case .text, .retrying, .checkpoint, .stepLimitReached, .telemetry: break
            }
        }
        #expect(order.count == 4)
        #expect(order[0].hasPrefix("start"))
        #expect(order[1] == order[0].replacingOccurrences(of: "start", with: "end"))
        #expect(order[2].hasPrefix("start"))
    }

    @Test func failedSerialCallSkipsTheRestOfItsStep() async throws {
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: try Fixture.data("openai_tool_stream.txt")),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let ran = Mutex<[String]>([])
        let later = Mutex<[Int]>([])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m"), serialTools: ["read_page", "search_web"]) { call in
            ran.withLock { $0.append(call.name) }
            later.withLock { $0.append(call.laterInStep) }
            return .failure("nope")
        }
        for try await _ in stream {}
        #expect(ran.withLock { $0.count } == 1)
        #expect(later.withLock { $0 } == [1])
        let messages = try #require(harness.requests[1].json["messages"] as? [[String: Any]])
        let results = messages.filter { $0["role"] as? String == "tool" }.compactMap { $0["content"] as? String }
        #expect(results.count == 2)
        #expect(results[1].contains("Skipped"))
    }

    @Test func anthropicAgentStepsMarkCachePoints() async throws {
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: try Fixture.data("anthropic_tool_stream.txt")),
            StubResponse(body: Data(Self.anthropicAnswer.utf8)),
        ])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            AIToolOutput(content: "page", summary: "page")
        }
        for try await _ in stream {}
        let body = harness.requests[1].json
        let system = try #require(body["system"] as? [[String: Any]])
        #expect((system[0]["cache_control"] as? [String: String])?["type"] == "ephemeral")
        let messages = try #require(body["messages"] as? [[String: Any]])
        let lastBlocks = try #require(messages.last?["content"] as? [[String: Any]])
        #expect((lastBlocks.last?["cache_control"] as? [String: String])?["type"] == "ephemeral")
        #expect(lastBlocks.last?["type"] as? String == "tool_result")
    }

    @Test func anthropicCachesInstructionsEvenForAOneShotSummary() throws {
        let request = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "m", system: "Long stable instructions", turns: [.user("Summarize")], tools: [], toolsLocked: false)
        let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
        let system = try #require(body["system"] as? [[String: Any]])
        #expect((system[0]["cache_control"] as? [String: String])?["type"] == "ephemeral")
        let messages = try #require(body["messages"] as? [[String: Any]])
        #expect(messages.first?["content"] is String)
    }

    @Test func longAnthropicToolLoopsKeepCacheCheckpointsInsideTheLookback() throws {
        var turns: [AITurn] = [.user("Go")]
        for index in 0..<15 {
            let call = AIToolCall(id: "call\(index)", name: "read_page", arguments: "{}")
            turns.append(.assistant("", calls: [call]))
            turns.append(.tool(callID: call.id, name: call.name, content: "page"))
        }
        let request = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "m", system: "Sys", turns: turns, tools: Self.tools, toolsLocked: false)
        let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
        let messages = try #require(body["messages"] as? [[String: Any]])
        #expect(messages.count == 31)
        func cached(_ index: Int) -> Bool {
            guard let blocks = messages[index]["content"] as? [[String: Any]] else { return false }
            return blocks.contains { ($0["cache_control"] as? [String: String])?["type"] == "ephemeral" }
        }
        #expect(cached(11) && cached(23) && cached(30))
        #expect((11...30).filter(cached).count == 3)
    }

    @Test func anthropicToollessChatReusesInstructionsAcrossDifferentSelectedPages() async throws {
        let reply = StubResponse(body: Data(Self.anthropicAnswer.utf8))
        let harness = Harness(.anthropic, stubs: [reply, reply])
        let model = AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-5")
        let instructions = AuxPrompts.system()
        let first = AIMessage(role: .user, text: "Explain this.")
        let previous = AIMessage(role: .assistant, text: "Earlier answer [1].")
        for selection in ["Page one selection", "Page two selection"] {
            let page = PageContext(url: URL(string: "https://example.com")!, title: "Current page", text: "Page body", selection: selection)
            let ask = AIMessage(role: .user, text: "What is selected?\n\n" + AuxPrompts.pageContext(page, model: AIModelChoice(provider: .anthropic, modelID: "m")))
            let stream = harness.service.agent(system: instructions, messages: [first, previous, ask], tools: [],
                                               model: model, conversationID: "saved-local-chat") { _ in
                .failure("A text-only turn has no tools")
            }
            var text = ""
            for try await event in stream { if case .text(let delta) = event { text += delta } }
            #expect(text.contains("[1]"))
        }
        #expect(harness.requests.count == 2)
        for (request, selection) in zip(harness.requests, ["Page one selection", "Page two selection"]) {
            let body = request.json
            let system = try #require(body["system"] as? [[String: Any]])
            #expect(system.first?["text"] as? String == instructions)
            #expect((system.first?["cache_control"] as? [String: String])?["type"] == "ephemeral")
            #expect(body["tools"] == nil)
            #expect(body["prompt_cache_key"] == nil)
            let messages = try #require(body["messages"] as? [[String: Any]])
            #expect(messages.dropLast().compactMap { $0["content"] as? String } == [first.text, previous.text])
            let current = try #require((messages.last?["content"] as? [[String: Any]])?.last)
            #expect((current["text"] as? String)?.contains("<selection>\n\(selection)\n</selection>") == true)
            #expect((current["cache_control"] as? [String: String])?["type"] == "ephemeral")
        }
    }

    @Test func openAIReceivesAStableKeyForTheSameLocalChat() async throws {
        let reply = StubResponse(body: try Fixture.data("openai_stream.txt"))
        let harness = Harness(.openAI, stubs: [reply, reply, reply])
        let messages = [AIMessage(role: .user, text: "Hello")]
        let model = AIModelChoice(provider: .openAI, modelID: "gpt-5-mini")
        for id in ["first-local-chat", "first-local-chat", "second-local-chat"] {
            let stream = harness.service.agent(system: "Sys", messages: messages, tools: [], model: model, conversationID: id) { _ in
                .failure("A text-only turn has no tools")
            }
            for try await _ in stream {}
        }
        let keys = harness.requests.compactMap { $0.json["prompt_cache_key"] as? String }
        #expect(keys.count == 3 && keys.allSatisfy { $0.count == 64 })
        #expect(Set(keys).count == 2)
        #expect(keys.first == keys.dropFirst().first)
        #expect(!keys.contains("first-local-chat"))
    }

    @Test func gatewayCacheOptionsFollowTheSelectedProvider() throws {
        func payload(_ provider: AIProviderKind, _ model: String, conversationID: String? = "first-local-chat") throws -> [String: Any] {
            let request = try ProviderAPI.streamRequest(provider: provider, key: "test", model: model, system: "Sys",
                turns: [.user("Hello")], tools: Self.tools, toolsLocked: false, conversationID: conversationID)
            let data = try #require(request.httpBody)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let anthropic = try payload(.openRouter, "anthropic/claude-sonnet-5")
        let openAI = try payload(.openRouter, "openai/gpt-5-mini")
        let key = try #require(anthropic["session_id"] as? String)
        #expect(key.count == 64 && key == openAI["session_id"] as? String)
        #expect(anthropic["cache_control"] as? [String: String] == ["type": "ephemeral"])
        #expect(openAI["cache_control"] == nil)
        let gateway = try payload(.aiGateway, "anthropic/claude-sonnet-5")
        #expect(gateway["session_id"] as? String == key)
        #expect(gateway["caching"] as? String == "auto")
        #expect(gateway["providerOptions"] == nil)
        let gatewayOneShot = try payload(.aiGateway, "anthropic/claude-sonnet-5", conversationID: nil)
        #expect(gatewayOneShot["caching"] as? String == "auto")
        #expect(gatewayOneShot["session_id"] == nil && gatewayOneShot["providerOptions"] == nil)
        // One-shot summary/research (no tools, no conversationID) avoids cache-writing the unique user prompt and caches only system.
        let oneShotSummaryReq = try ProviderAPI.streamRequest(provider: .aiGateway, key: "test", model: "anthropic/claude-sonnet-5", system: "Sys",
            turns: [.user("Summarize")], tools: [], toolsLocked: false, conversationID: nil)
        let oneShotBody = try #require(oneShotSummaryReq.httpBody)
        let oneShotSummary = try #require(try JSONSerialization.jsonObject(with: oneShotBody) as? [String: Any])
        #expect(oneShotSummary["caching"] == nil)
        let oneShotMessages = try #require(oneShotSummary["messages"] as? [[String: Any]])
        let oneShotSystem = try #require(oneShotMessages.first?["content"] as? [[String: Any]])
        #expect((oneShotSystem.first?["cache_control"] as? [String: String])?["type"] == "ephemeral")
        let gemini = try payload(.gemini, "gemini")
        #expect(gemini["session_id"] == nil && gemini["providerOptions"] == nil && gemini["prompt_cache_key"] == nil)
        let oneShot = try payload(.openRouter, "anthropic/claude-sonnet-5", conversationID: nil)
        #expect(oneShot["session_id"] == nil && oneShot["cache_control"] == nil)
    }

    @Test func maxReasoningUsesTheHighestSupportedOpenAIEffort() throws {
        for (model, effort, path) in [
            ("gpt-6.2-astra", "max", "/v1/responses"),
            ("gpt-5.6-sol", "max", "/v1/chat/completions"),
            ("gpt-5.5", "xhigh", "/v1/chat/completions"),
            ("gpt-5.4", "xhigh", "/v1/chat/completions"),
            ("gpt-5.3-codex", "xhigh", "/v1/responses"),
            ("gpt-5.2", "xhigh", "/v1/chat/completions"),
            ("gpt-5", "high", "/v1/chat/completions"),
        ] {
            let request = try ProviderAPI.streamRequest(provider: .openAI, key: "test", model: model, system: "Sys",
                turns: [.user("Hello")], tools: Self.tools, toolsLocked: false, thinking: .max)
            let data = try #require(request.httpBody)
            let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let sent = (body["reasoning"] as? [String: String])?["effort"] ?? body["reasoning_effort"] as? String
            #expect(sent == effort)
            #expect(request.url?.path == path)
            #expect(body["tools"] != nil)
        }
    }

    @Test func thinkingModeRespectsAnthropicCapsGeminiOpenAIOffResellersAndTimeouts() throws {
        func json(of request: URLRequest) throws -> [String: Any] {
            let data = try #require(request.httpBody)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        // 1. Anthropic never inflates max_tokens above allowed cap; disables thinking when <= 1024.
        let tinyCap = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, maxTokens: 1_024, thinking: .high)
        let tinyBody = try json(of: tinyCap)
        #expect(tinyBody["max_tokens"] as? Int == 1_024)
        #expect(tinyBody["thinking"] == nil)

        let smallCap = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, maxTokens: 2_048, thinking: .high)
        let smallBody = try json(of: smallCap)
        #expect(smallBody["max_tokens"] as? Int == 2_048)
        #expect((smallBody["thinking"] as? [String: Any])?["budget_tokens"] as? Int == 1_024)

        let midCap = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, maxTokens: 8_192, thinking: .max)
        let midBody = try json(of: midCap)
        #expect(midBody["max_tokens"] as? Int == 8_192)
        #expect((midBody["thinking"] as? [String: Any])?["budget_tokens"] as? Int == 7_168)

        // 2. Gemini omits reasoning_effort on .off and on non-thinking models, caps .max at "high".
        let geminiOff = try json(of: ProviderAPI.streamRequest(provider: .gemini, key: "k", model: "gemini-2.5-pro", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .off))
        #expect(geminiOff["reasoning_effort"] == nil)
        let gemmaHigh = try json(of: ProviderAPI.streamRequest(provider: .gemini, key: "k", model: "gemma-3-27b-it", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .high))
        #expect(gemmaHigh["reasoning_effort"] == nil)
        let gemini20Flash = try json(of: ProviderAPI.streamRequest(provider: .gemini, key: "k", model: "gemini-2.0-flash", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .high))
        #expect(gemini20Flash["reasoning_effort"] == nil)
        let geminiMax = try json(of: ProviderAPI.streamRequest(provider: .gemini, key: "k", model: "gemini-2.5-pro", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max))
        #expect(geminiMax["reasoning_effort"] as? String == "high")

        // 3. OpenAI sends "none" on .off only for GPT-5.1+ / GPT-6+ (non-pro/codex/deep-research).
        for model in ["gpt-5.1", "gpt-5.2", "gpt-5.4", "gpt-5.5"] {
            let body = try json(of: ProviderAPI.streamRequest(provider: .openAI, key: "k", model: model, system: "",
                turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .off))
            #expect(body["reasoning_effort"] as? String == "none", "\(model)")
        }
        let gpt6Off = try json(of: ProviderAPI.streamRequest(provider: .openAI, key: "k", model: "gpt-6.2-astra", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .off))
        #expect((gpt6Off["reasoning"] as? [String: String])?["effort"] == "none")
        for model in ["gpt-5", "gpt-5-mini", "o3", "o4-mini", "gpt-4.1", "gpt-5-pro", "gpt-5.3-codex"] {
            let body = try json(of: ProviderAPI.streamRequest(provider: .openAI, key: "k", model: model, system: "",
                turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .off))
            #expect(body["reasoning_effort"] == nil && body["reasoning"] == nil, "\(model)")
        }

        // 4. OpenRouter and AI Gateway pass xhigh / max instead of capping to high.
        let orMax = try json(of: ProviderAPI.streamRequest(provider: .openRouter, key: "k", model: "anthropic/claude-opus-4.6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max))
        #expect((orMax["reasoning"] as? [String: String])?["effort"] == "xhigh")
        let gwAnthropic = try json(of: ProviderAPI.streamRequest(provider: .aiGateway, key: "k", model: "anthropic/claude-opus-4.6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max))
        #expect(gwAnthropic["reasoning_effort"] as? String == "max")
        let gwOpenAI = try json(of: ProviderAPI.streamRequest(provider: .aiGateway, key: "k", model: "openai/gpt-5.4", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max))
        #expect(gwOpenAI["reasoning_effort"] as? String == "xhigh")
        let gwGemini = try json(of: ProviderAPI.streamRequest(provider: .aiGateway, key: "k", model: "google/gemini-2.5-pro", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max))
        #expect(gwGemini["reasoning_effort"] as? String == "high")

        // 5. Non-Responses routes raise timeoutInterval to 600s for .high / .max thinking.
        let highAnthropic = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .high)
        let maxOpenRouter = try ProviderAPI.streamRequest(provider: .openRouter, key: "k", model: "anthropic/claude-opus-4.6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .max)
        let medAnthropic = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .medium)
        let responsesReq = try ProviderAPI.streamRequest(provider: .openAI, key: "k", model: "gpt-5-pro", system: "",
            turns: [.user("Hi")], tools: [], toolsLocked: false, thinking: .high)
        #expect(highAnthropic.timeoutInterval == 600)
        #expect(maxOpenRouter.timeoutInterval == 600)
        #expect(medAnthropic.timeoutInterval == 120)
        #expect(responsesReq.timeoutInterval == 900)
    }

    @Test func anthropicCacheCheckpointsNeverLandOnThinkingBlocks() throws {
        var turns: [AITurn] = [.user("Go")]
        for index in 0..<15 {
            let call = AIToolCall(id: "call\(index)", name: "read_page", arguments: "{}")
            let thinking: [AIThinkingBlock] = index.isMultiple(of: 2)
                ? [AIThinkingBlock(thinking: "Plan \(index)", signature: "sig_\(index)")]
                : [AIThinkingBlock(redactedData: "redacted_\(index)")]
            turns.append(.assistant("", calls: [call], thinking: thinking))
            turns.append(.tool(callID: call.id, name: call.name, content: "page \(index)"))
        }
        // Also end with an assistant message that has thinking + text to stress `last`.
        turns.append(.assistant("Summary", thinking: [AIThinkingBlock(thinking: "Final thought", signature: "sig_final")]))

        let request = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "claude-sonnet-4-6", system: "Sys",
            turns: turns, tools: Self.tools, toolsLocked: false, thinking: .high)
        let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
        let messages = try #require(body["messages"] as? [[String: Any]])
        var cachedCount = 0
        for message in messages {
            guard let blocks = message["content"] as? [[String: Any]] else { continue }
            for block in blocks {
                let type = block["type"] as? String
                if block["cache_control"] != nil {
                    #expect(type != "thinking" && type != "redacted_thinking", "cache_control landed on \(type ?? "nil")")
                    cachedCount += 1
                }
            }
        }
        #expect(cachedCount == 3)
    }

    @Test func cancelledAgentRequestPropagatesCancellationError() async {
        let harness = Harness(.openAI, stub: StubResponse(body: Data(), dropWith: .cancelled))
        await #expect(throws: CancellationError.self) {
            for try await _ in harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Hi")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m"), execute: { _ in AIToolOutput(content: "ok", summary: "ok") }) {}
        }
    }

    @Test func olderStatesShrinkToTheirSummary() async throws {
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: try Fixture.data("anthropic_tool_stream.txt")),
            StubResponse(body: try Fixture.data("anthropic_tool_stream.txt")),
            StubResponse(body: Data(Self.anthropicAnswer.utf8)),
        ])
        let count = Mutex(0)
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            let n = count.withLock { $0 += 1; return $0 }
            return AIToolOutput(content: "full page \(n) " + String(repeating: "details ", count: 300), summary: "page \(n)", stateKey: "tab")
        }
        for try await _ in stream {}
        let messages = try #require(harness.requests[2].json["messages"] as? [[String: Any]])
        let results = messages.compactMap { ($0["content"] as? [[String: Any]])?.first { $0["type"] as? String == "tool_result" }?["content"] as? String }
        #expect(results.count == 2)
        #expect(results[0].hasPrefix("(Outdated") && results[0].contains("page 1"))
        #expect(results[1].contains("full page 2"))
    }

    @Test func jsonValueRoundTrips() throws {
        let value = JSONValue.parse(#"{"a":[1,true,"x",null],"b":{"c":2.5}}"#)
        #expect(value?["a"] == .array([.number(1), .bool(true), .string("x"), .null]))
        #expect(value?["b"]?["c"] == .number(2.5))
        let data = try JSONEncoder().encode(value)
        #expect(JSONValue.parse(String(decoding: data, as: UTF8.self)) == value)
    }
}

/// Which providers are configured depends on the custom endpoints saved in UserDefaults (`CustomEndpointStore`), which
/// these tests set, so they run one at a time in one suite.
@Suite("Configured providers and custom endpoints", .serialized)
struct CustomEndpointTests {
    @Test func configuredProvidersListsKeyedOnesWithOnDeviceFirst() {
        let prevOpenAI = CustomEndpointStore.baseURLString(for: .customOpenAI)
        let prevAnthropic = CustomEndpointStore.baseURLString(for: .customAnthropic)
        defer {
            CustomEndpointStore.setBaseURL(prevOpenAI, for: .customOpenAI)
            CustomEndpointStore.setBaseURL(prevAnthropic, for: .customAnthropic)
        }
        CustomEndpointStore.setBaseURL(nil, for: .customOpenAI)
        CustomEndpointStore.setBaseURL(nil, for: .customAnthropic)

        let service = AIService(keys: InMemoryKeyStore([.gemini: "AIza", .anthropic: "sk-ant", .openAI: " "]))
        let expected: [AIProviderKind] = [.anthropic, .gemini]
        let providers = service.configuredProviders()
        if AIService.onDeviceStatus == .available {
            #expect(providers == [.onDevice] + expected)
        } else {
            #expect(providers == expected)
        }
    }

    @Test func keylessCustomEndpointsAreConfiguredAndUseMaxEffort() throws {
        let prevOpenAI = CustomEndpointStore.baseURLString(for: .customOpenAI)
        let prevAnthropic = CustomEndpointStore.baseURLString(for: .customAnthropic)
        defer {
            CustomEndpointStore.setBaseURL(prevOpenAI, for: .customOpenAI)
            CustomEndpointStore.setBaseURL(prevAnthropic, for: .customAnthropic)
        }

        CustomEndpointStore.setBaseURL(nil, for: .customOpenAI)
        CustomEndpointStore.setBaseURL(nil, for: .customAnthropic)

        // Key alone without base URL is NOT configured for custom providers.
        let keyedNoURL = AIService(keys: InMemoryKeyStore([.customOpenAI: "secret", .anthropic: "sk-ant"]))
        #expect(!keyedNoURL.isConfigured(.customOpenAI))
        #expect(!keyedNoURL.isConfigured(.customAnthropic))
        #expect(keyedNoURL.isConfigured(.anthropic))
        #expect(!keyedNoURL.isConfigured(.openAI))
        #expect(!keyedNoURL.configuredProviders().contains(.customOpenAI))

        // Invalid base URL is NOT configured.
        CustomEndpointStore.setBaseURL("not-a-url", for: .customOpenAI)
        #expect(!keyedNoURL.isConfigured(.customOpenAI))

        // Base URL WITHOUT API key IS configured (Ollama, LM Studio, vLLM).
        CustomEndpointStore.setBaseURL("http://localhost:11434/v1", for: .customOpenAI)
        CustomEndpointStore.setBaseURL("https://proxy.example.com/v1", for: .customAnthropic)
        let keyless = AIService(keys: InMemoryKeyStore())
        #expect(keyless.isConfigured(.customOpenAI))
        #expect(keyless.isConfigured(.customAnthropic))
        #expect(keyless.configuredProviders().contains(.customOpenAI))
        #expect(keyless.configuredProviders().contains(.customAnthropic))
        #expect(keyless.isConfigured(.onDevice) == (AIService.onDeviceStatus == .available))

        // Custom OpenAI passes xhigh for general models, max for gpt-6, high for gpt-5.
        for (model, expected) in [("local-model", "xhigh"), ("gpt-6", "max"), ("gpt-5", "high")] {
            let request = try ProviderAPI.streamRequest(provider: .customOpenAI, key: "", model: model, system: "",
                turns: [.user("Hello")], tools: [], toolsLocked: false, thinking: .max)
            let data = try #require(request.httpBody)
            let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(body["reasoning_effort"] as? String == expected, "\(model)")
        }
    }
}
