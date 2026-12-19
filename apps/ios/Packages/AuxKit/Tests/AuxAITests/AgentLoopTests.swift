import Foundation
import Synchronization
import Testing
@testable import AuxAI

@Suite("Agent loop: states, screenshots, early tools, step model")
struct AgentLoopTests {
    static let tools = AgentTests.tools
    static let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])

    static func anthropicAnswer(_ text: String) -> Data {
        Data("""
        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\(text)"}}

        event: message_stop
        data: {"type":"message_stop"}


        """.utf8)
    }

    /// A chat longer than a model can take lets go of its oldest turns, never the question just asked.
    @Test func aVeryLongChatKeepsItsNewestTurns() {
        let long = String(repeating: "x", count: 100)
        let chat = (0..<10).map { AIMessage(role: $0.isMultiple(of: 2) ? .user : .assistant, text: "\($0)\(long)") }
        #expect(AIService.recent(chat) == chat)
        let kept = AIService.recent(chat + [AIMessage(role: .user, text: "now")], budget: 350)
        #expect(kept.map { $0.text.prefix(1) } == ["8", "9", "n"])
        #expect(kept.first?.role == .user)
        // One message bigger than the budget still goes: it's what was asked.
        #expect(AIService.recent([AIMessage(role: .user, text: long)], budget: 10).count == 1)
    }

    @Test func truncationLeavesHeadroomSoTheCachedPrefixDoesNotMoveEveryTurn() {
        let base = (0..<30).map { AIMessage(role: $0.isMultiple(of: 2) ? .user : .assistant, text: String(repeating: "x", count: 100) + String($0)) }
        let first = AIService.recent(base, budget: 1_000)
        #expect(first.count < base.count)
        var grown = base
        for pair in 0..<3 {
            grown.append(AIMessage(role: .user, text: String(repeating: "y", count: 10) + "\(pair)q"))
            grown.append(AIMessage(role: .assistant, text: String(repeating: "y", count: 10) + "\(pair)a"))
            let next = AIService.recent(grown, budget: 1_000)
            #expect(next.first == first.first)
        }
        // Even well past the first truncation, prefix-aligned chunks stay pinned across turns within a chunk.
        let extra = AIService.recent(grown + [AIMessage(role: .user, text: String(repeating: "z", count: 80))], budget: 1_000)
        #expect(extra.first == first.first)
    }

    @Test func recentTurnsDoesNotOpenOnAnOutdatedScreenshotPlaceholder() {
        let turns: [AITurn] = [
            .user(String(repeating: "a", count: 400)),
            .assistant("ok"),
            .user(AIService.outdatedScreenshot),
            .user("Follow-up question"),
            .assistant("Short answer"),
        ]
        let kept = AIService.recentTurns(turns, budget: 200)
        #expect(kept.first == .user("Follow-up question"))
    }

    @Test func continuingTranscriptWithImageFallsBackOnTextOnlyModel() async throws {
        let harness = Harness(.openAI, stubs: [
            StubResponse(status: 400, headers: ["content-type": "application/json"], body: Data(#"{"error":{"message":"Invalid content type. image_url is only supported by certain models."}}"#.utf8)),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let prior: [AITurn] = [
            .user("Earlier"),
            .assistant("", calls: [AIToolCall(id: "c1", name: "read_page", arguments: "{}")]),
            .tool(callID: "c1", name: "read_page", content: "page"),
            .image(Self.jpeg),
            .assistant("Saw it."),
            .user("Now use a text model"),
        ]
        let stream = harness.service.agent(system: "Sys", messages: [], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m"), continuing: prior) { _ in
            AIToolOutput(content: "ok", summary: "ok")
        }
        let result = try await Self.drain(stream)
        #expect(result.text.hasPrefix("Rust's borrow checker"))
        #expect(harness.requests.count == 2)
        #expect(!String(decoding: harness.requests[1].body, as: UTF8.self).contains("image_url"))
    }

    @Test func whitespaceOnlyStepModelReplyFallsBackToMainModel() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: tool),
            StubResponse(body: Self.anthropicAnswer("   \\n")),
            StubResponse(body: Self.anthropicAnswer("Main answer.")),
        ])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "main"), stepModel: AIModelChoice(provider: .anthropic, modelID: "fast")) { _ in
            AIToolOutput(content: "results", summary: "searched")
        }
        let result = try await Self.drain(stream)
        #expect(harness.requests.map { $0.json["model"] as? String } == ["main", "fast", "main"])
        #expect(result.text.hasSuffix("Main answer."))
    }

    /// Collects a run's text and events.
    private static func drain(_ stream: AsyncThrowingStream<AIAgentEvent, Error>) async throws -> (text: String, events: [AIAgentEvent]) {
        var text = ""
        var events: [AIAgentEvent] = []
        for try await event in stream {
            events.append(event)
            if case .text(let delta) = event { text += delta }
        }
        return (text, events)
    }

    private static func toolResults(_ body: [String: Any]) -> [String] {
        let messages = body["messages"] as? [[String: Any]] ?? []
        return messages.flatMap { ($0["content"] as? [[String: Any]]) ?? [] }
            .filter { $0["type"] as? String == "tool_result" }
            .compactMap { $0["content"] as? String }
    }

    // MARK: States

    @Test func shortEarlierStatesStayWhenRetiringThemWouldCostMoreCache() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: tool), StubResponse(body: tool), StubResponse(body: tool),
            StubResponse(body: Self.anthropicAnswer("Done.")),
        ])
        let count = Mutex(0)
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            let n = count.withLock { $0 += 1; return $0 }
            return n == 2
                ? AIToolOutput(content: "delta 2", summary: "change 2", stateKey: "page", isDelta: true)
                : AIToolOutput(content: "full \(n)", summary: "page \(n)", stateKey: "page")
        }
        _ = try await Self.drain(stream)
        #expect(harness.requests.count == 4)
        #expect(Self.toolResults(harness.requests[2].json) == ["full 1", "delta 2"])
        let after = Self.toolResults(harness.requests[3].json)
        #expect(after == ["full 1", "delta 2", "full 3"])
    }

    @Test func aCloseFullStateRetiresTheLargeStateItReplaces() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: tool), StubResponse(body: tool),
            StubResponse(body: Self.anthropicAnswer("Done.")),
        ])
        let count = Mutex(0)
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            let n = count.withLock { $0 += 1; return $0 }
            return AIToolOutput(content: "full \(n) " + String(repeating: "details ", count: 300), summary: "page \(n)", stateKey: "page")
        }
        _ = try await Self.drain(stream)
        let after = Self.toolResults(harness.requests[2].json)
        #expect(after.count == 2)
        #expect(after[0].hasPrefix("(Outdated") && after[0].contains("page 1"))
        #expect(after[1].contains("full 2") && after[1].contains("details"))
    }

    // MARK: Screenshots

    @Test func anthropicPutsTheScreenshotAfterToolResults() throws {
        let call = AIToolCall(id: "t1", name: "read_page", arguments: "{}")
        let request = try ProviderAPI.streamRequest(provider: .anthropic, key: "k", model: "m", system: "S", turns: [
            .user("Go"), .assistant("", calls: [call]), .tool(callID: "t1", name: "read_page", content: "page"), .image(Self.jpeg),
        ], tools: Self.tools, toolsLocked: false)
        let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
        let messages = try #require(body["messages"] as? [[String: Any]])
        #expect(messages.map { $0["role"] as? String } == ["user", "assistant", "user"])
        let blocks = try #require(messages[2]["content"] as? [[String: Any]])
        #expect(blocks.map { $0["type"] as? String } == ["tool_result", "image"])
        let source = try #require(blocks[1]["source"] as? [String: Any])
        #expect(source["type"] as? String == "base64")
        #expect(source["media_type"] as? String == "image/jpeg")
        #expect(source["data"] as? String == Self.jpeg.base64EncodedString())
    }

    @Test func openAISendsTheScreenshotAsAUserMessageAfterTools() throws {
        let calls = [AIToolCall(id: "a", name: "read_page", arguments: "{}"), AIToolCall(id: "b", name: "list_tabs", arguments: "{}")]
        for provider in [AIProviderKind.openAI, .gemini, .openRouter, .aiGateway] {
            let request = try ProviderAPI.streamRequest(provider: provider, key: "k", model: "m", system: "S", turns: [
                .user("Go"), .assistant("", calls: calls),
                .tool(callID: "a", name: "read_page", content: "page"), .tool(callID: "b", name: "list_tabs", content: "tabs"),
                .image(Self.jpeg),
            ], tools: Self.tools, toolsLocked: false)
            let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
            let messages = try #require(body["messages"] as? [[String: Any]])
            #expect(messages.map { $0["role"] as? String } == ["system", "user", "assistant", "tool", "tool", "user"])
            let parts = try #require(messages[5]["content"] as? [[String: Any]])
            #expect(parts.map { $0["type"] as? String } == ["text", "image_url"])
            #expect(parts[0]["text"] as? String == "Screenshot of the page:")
            #expect((parts[1]["image_url"] as? [String: Any])?["url"] as? String == "data:image/jpeg;base64,\(Self.jpeg.base64EncodedString())")
        }
    }

    @Test func theNewestTwoScreenshotsStayAndAnEarlierOneRetiresAtItsSecondCover() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: tool), StubResponse(body: tool), StubResponse(body: tool),
            StubResponse(body: Self.anthropicAnswer("Done.")),
        ])
        let count = Mutex(0)
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            let n = count.withLock { $0 += 1; return $0 }
            return AIToolOutput(content: "page \(n)", summary: "page", image: Data([UInt8(n)]))
        }
        _ = try await Self.drain(stream)

        // With only two pictures both stay, so the model can compare them.
        let middle = try #require(harness.requests[2].json["messages"] as? [[String: Any]])
        let firstPair = try #require(middle[2]["content"] as? [[String: Any]])
        #expect(firstPair.map { $0["type"] as? String } == ["tool_result", "image"])
        let secondPair = try #require(middle[4]["content"] as? [[String: Any]])
        #expect(secondPair.map { $0["type"] as? String } == ["tool_result", "image"])

        // The third picture is the first one's second cover: it can now retire.
        let messages = try #require(harness.requests[3].json["messages"] as? [[String: Any]])
        let first = try #require(messages[2]["content"] as? [[String: Any]])
        #expect(first.map { $0["type"] as? String } == ["tool_result", "text"])
        #expect(first[1]["text"] as? String == AIService.outdatedScreenshot)
        let second = try #require(messages[4]["content"] as? [[String: Any]])
        #expect((second[1]["source"] as? [String: Any])?["data"] as? String == Data([2]).base64EncodedString())
        let latest = try #require(messages[6]["content"] as? [[String: Any]])
        #expect(latest.map { $0["type"] as? String } == ["tool_result", "image"])
        #expect((latest[1]["source"] as? [String: Any])?["data"] as? String == Data([3]).base64EncodedString())
    }


    @Test func modelThatRejectsImagesRetriesWithoutThem() async throws {
        let tool = try Fixture.data("openai_tool_stream.txt")
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: tool),
            StubResponse(status: 400, headers: ["content-type": "application/json"], body: Data(#"{"error":{"message":"Invalid content type. image_url is only supported by certain models."}}"#.utf8)),
            StubResponse(body: tool),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m")) { call in
            AIToolOutput(content: "ok \(call.name)", summary: call.name, image: Self.jpeg)
        }
        let result = try await Self.drain(stream)
        #expect(result.text.hasPrefix("Rust's borrow checker"))
        #expect(harness.requests.count == 4)
        #expect(String(decoding: harness.requests[1].body, as: UTF8.self).contains("image_url"))
        for index in [2, 3] {
            let body = String(decoding: harness.requests[index].body, as: UTF8.self)
            #expect(!body.contains("image_url"))
            #expect(body.contains("this model can't read images"))
        }
    }

    // MARK: Early start

    /// Splits a fixture so the part from `marker` on arrives after a pause.
    private static func held(_ fixture: String, at marker: String, onTail: @escaping @Sendable () -> Void) throws -> StubResponse {
        let text = try Fixture.text(fixture)
        let split = try #require(text.range(of: marker))
        return StubResponse(body: Data(text[..<split.lowerBound].utf8), tail: Data(text[split.lowerBound...].utf8), tailDelay: .milliseconds(400), onTail: onTail)
    }

    @Test func readOnlyCallStartsBeforeTheStepEnds() async throws {
        let finished = Mutex(false)
        let harness = Harness(.anthropic, stubs: [
            try Self.held("anthropic_tool_stream.txt", at: "event: message_delta") { finished.withLock { $0 = true } },
            StubResponse(body: Self.anthropicAnswer("Done.")),
        ])
        let runs = Mutex<[Bool]>([])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
            runs.withLock { $0.append(finished.withLock { $0 }) }
            return AIToolOutput(content: "results", summary: "searched")
        }
        let result = try await Self.drain(stream)
        #expect(runs.withLock { $0 } == [false])
        #expect(result.events.filter { if case .toolStarted = $0 { true } else { false } }.count == 1)
        #expect(result.events.filter { if case .toolFinished = $0 { true } else { false } }.count == 1)
        #expect(Self.toolResults(harness.requests[1].json) == ["results"])
        #expect(result.text == "Let me look.Done.")
    }

    @Test func noEarlyStartAfterASerialCall() async throws {
        let stream = """
        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_page","arguments":"{\\"url\\":\\"https://a.com\\"}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"search_web","arguments":"{\\"query\\":\\"x\\"}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":2,"id":"call_c","type":"function","function":{"name":"list_tabs","arguments":"{}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":3,"id":"call_d","type":"function","function":{"name":"read_page","arguments":"{}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

        data: [DONE]


        """
        let split = try #require(stream.range(of: #"data: {"choices":[{"index":0,"delta":{},"finish"#))
        let finished = Mutex(false)
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: Data(stream[..<split.lowerBound].utf8), tail: Data(stream[split.lowerBound...].utf8), tailDelay: .milliseconds(400)) {
                finished.withLock { $0 = true }
            },
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let runs = Mutex<[String: Bool]>([:])
        let order = Mutex<[String]>([])
        let agent = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "m"), serialTools: ["search_web"]) { call in
            let early = finished.withLock { !$0 }
            runs.withLock { $0[call.id] = early }
            order.withLock { $0.append(call.id) }
            return AIToolOutput(content: "ok", summary: call.name)
        }
        _ = try await Self.drain(agent)
        #expect(runs.withLock { $0 } == ["call_a": true, "call_b": false, "call_c": false, "call_d": false])
        #expect(order.withLock { $0 } == ["call_a", "call_b", "call_c", "call_d"])
    }

    // MARK: Step model

    @Test func aStepModelAnswerIsTheAnswerInsteadOfBeingDiscarded() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: tool),
            StubResponse(body: tool),
            StubResponse(body: Self.anthropicAnswer("Step answer.")),
            StubResponse(body: Self.anthropicAnswer("Main answer.")),
        ])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "main"), stepModel: AIModelChoice(provider: .anthropic, modelID: "fast")) { _ in
            AIToolOutput(content: "results", summary: "searched")
        }
        let result = try await Self.drain(stream)
        #expect(harness.requests.map { $0.json["model"] as? String } == ["main", "fast", "fast"])
        #expect(result.text == "Let me look.Let me look.Step answer.")
        #expect(!result.events.contains(.retrying))
    }

    @Test func lastStepAlwaysUsesTheMainModel() async throws {
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let harness = Harness(.anthropic, stubs: [StubResponse(body: tool), StubResponse(body: Self.anthropicAnswer("Main answer."))])
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "main"), stepModel: AIModelChoice(provider: .anthropic, modelID: "fast"), maxSteps: 2) { _ in
            AIToolOutput(content: "results", summary: "searched")
        }
        _ = try await Self.drain(stream)
        #expect(harness.requests.map { $0.json["model"] as? String } == ["main", "main"])
    }

    @Test func collectorReportsCallsAsTheyComplete() {
        var collector = ProviderAPI.CallCollector()
        #expect(collector.add(.toolStart(index: 0, id: "a", name: "x")).isEmpty)
        #expect(collector.add(.toolArguments(index: 0, "{}")).isEmpty)
        #expect(collector.add(.toolStart(index: 1, id: "b", name: "y")).map(\.id) == ["a"])
        #expect(collector.add(.toolEnd(index: 1)).map(\.id) == ["b"])
        #expect(collector.add(.toolEnd(index: 1)).isEmpty)
        #expect(collector.calls.map(\.id) == ["a", "b"])
        var unnamed = ProviderAPI.CallCollector()
        unnamed.add(.toolStart(index: 2, id: nil, name: "z"))
        let reported = unnamed.add(.toolEnd(index: 2))
        #expect(reported.first?.id == unnamed.calls.first?.id)
    }

    @Test func suggestedStepModels() {
        #expect(AIService.suggestedStepModels(for: .anthropic) == ["claude-haiku-4-5"])
        #expect(AIService.suggestedStepModels(for: .onDevice).isEmpty)
        #expect(AIService.suggestedStepModels(for: .aiGateway).count == 3)
    }

    @Test func aLongRunRetiresItsOldestResultsToFit() {
        var turns: [AITurn] = [.user("Go")]
        for index in 0..<12 {
            turns.append(.assistant("", calls: [AIToolCall(id: "c\(index)", name: "read_page", arguments: "{}")]))
            turns.append(.tool(callID: "c\(index)", name: "read_page", content: String(repeating: "x", count: 10_000)))
        }
        turns[6] = .tool(callID: "c2", name: "ask_user", content: String(repeating: "y", count: 10_000))
        AIService.fit(&turns, within: 60_000, protected: [8])
        let kept = turns.reduce(0) { total, turn in
            if case .tool(_, _, let content) = turn { return total + content.utf8.count }
            return total
        }
        // Every older result that may go went in one go (aiming at three quarters), keeping the newest eight turns, the
        // person's answer and the page state diffs build on: six whole results stay.
        #expect(kept > 60_000 && kept < 61_000)
        guard case .tool(_, _, let answer) = turns[6], case .tool(_, _, let base) = turns[8] else { Issue.record("shape"); return }
        #expect(answer.count == 10_000 && base.count == 10_000)
        guard case .tool(_, _, let first) = turns[2], case .tool(_, _, let last) = turns[24] else { Issue.record("shape"); return }
        #expect(first.hasPrefix(AIService.retiredPrefix))
        #expect(last.count == 10_000)
        #expect(AIService.isTooLong(status: 400, message: "prompt is too long: 210000 tokens > 200000 maximum"))
        #expect(!AIService.isTooLong(status: 400, message: "Invalid content type."))
    }

    @Test func textOnlyStepModelDropsOutWithoutBlindingMainModel() async throws {
        let tool = try Fixture.data("openai_tool_stream.txt")
        let harness = Harness(.openAI, stubs: [
            StubResponse(body: tool),
            // Step 1 on text-only step model rejects images.
            StubResponse(status: 400, headers: ["content-type": "application/json"], body: Data(#"{"error":{"message":"Invalid content type. image_url is not supported."}}"#.utf8)),
            // Retry of Step 1 on main model succeeds with screenshot still intact and calls another tool returning screenshot 2.
            StubResponse(body: tool),
            // Step 2 stays on main model (step model dropped) with screenshots still attached.
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let stream = harness.service.agent(
            system: "Sys",
            messages: [AIMessage(role: .user, text: "Go")],
            tools: Self.tools,
            model: AIModelChoice(provider: .openAI, modelID: "gpt-5"),
            stepModel: AIModelChoice(provider: .openAI, modelID: "text-only-fast")
        ) { call in
            AIToolOutput(content: "ok \(call.name)", summary: call.name, image: Self.jpeg)
        }
        let result = try await Self.drain(stream)
        #expect(result.text.hasPrefix("Rust's borrow checker"))
        #expect(harness.requests.map { $0.json["model"] as? String } == ["gpt-5", "text-only-fast", "gpt-5", "gpt-5"])
        // Main model still receives image_url on both the retried step and subsequent steps.
        #expect(String(decoding: harness.requests[2].body, as: UTF8.self).contains("image_url"))
        #expect(String(decoding: harness.requests[3].body, as: UTF8.self).contains("image_url"))
        #expect(!String(decoding: harness.requests[2].body, as: UTF8.self).contains("this model can't read images"))
    }

    @Test func anthropicThinkingRunSkipsStepModelToKeepThinkingContinuity() async throws {
        let thinkingToolStep = Data("""
        event: content_block_start
        data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step plan"}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_step"}}

        event: content_block_stop
        data: {"type":"content_block_stop","index":0}

        event: content_block_start
        data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_web","input":{}}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"ramen\\"}"}}

        event: content_block_stop
        data: {"type":"content_block_stop","index":1}

        event: message_stop
        data: {"type":"message_stop"}


        """.utf8)
        let harness = Harness(.anthropic, stubs: [
            StubResponse(body: thinkingToolStep),
            StubResponse(body: thinkingToolStep),
            StubResponse(body: Self.anthropicAnswer("Done.")),
        ])
        let stream = harness.service.agent(
            system: "Sys",
            messages: [AIMessage(role: .user, text: "Go")],
            tools: Self.tools,
            model: AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-6", thinking: .high),
            stepModel: AIModelChoice(provider: .anthropic, modelID: "claude-haiku-4-5")
        ) { _ in
            AIToolOutput(content: "results", summary: "searched")
        }
        let result = try await Self.drain(stream)
        #expect(result.text == "Done.")
        #expect(harness.requests.map { $0.json["model"] as? String } == ["claude-sonnet-4-6", "claude-sonnet-4-6", "claude-sonnet-4-6"])
        #expect(harness.requests.allSatisfy { ($0.json["thinking"] as? [String: Any])?["type"] as? String == "enabled" })

        // Protocol guard: if a caller manually passes an unthought assistant tool turn in the current turn, thinking is omitted.
        let unthoughtReq = try ProviderAPI.streamRequest(
            provider: .anthropic,
            key: "k",
            model: "claude-sonnet-4-6",
            system: "Sys",
            turns: [
                .user("Go"),
                .assistant("", calls: [AIToolCall(id: "t1", name: "search_web", arguments: "{}")]),
                .tool(callID: "t1", name: "search_web", content: "ok"),
            ],
            tools: Self.tools,
            toolsLocked: false,
            thinking: .high
        )
        let unthoughtData = try #require(unthoughtReq.httpBody)
        let unthoughtBody = try #require(try JSONSerialization.jsonObject(with: unthoughtData) as? [String: Any])
        #expect(unthoughtBody["thinking"] == nil)
    }

    @Test func interleavedParallelToolCallsWaitForCompleteArguments() async throws {
        // OpenAI Chat Completions emitting both tool headers with empty arguments before streaming their arguments.
        let interleavedChat = """
        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_page","arguments":""}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"search_web","arguments":""}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"url\\":\\"https://a.com\\"}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\\"query\\":\\"swift\\"}"}}]}}]}

        data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

        data: [DONE]


        """
        let chatHarness = Harness(.openAI, stubs: [
            StubResponse(body: Data(interleavedChat.utf8)),
            StubResponse(body: try Fixture.data("openai_stream.txt")),
        ])
        let chatCalls = Mutex<[AIToolCall]>([])
        let chatStream = chatHarness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "gpt-5")) { call in
            chatCalls.withLock { $0.append(call) }
            guard let value = call.input["url"]?.string ?? call.input["query"]?.string, !value.isEmpty else {
                return .failure("missing required argument")
            }
            return AIToolOutput(content: "ok \(value)", summary: value)
        }
        _ = try await Self.drain(chatStream)
        let ranChat = chatCalls.withLock { $0 }
        #expect(ranChat.count == 2)
        #expect(ranChat.first { $0.id == "call_a" }?.input["url"]?.string == "https://a.com")
        #expect(ranChat.first { $0.id == "call_b" }?.input["query"]?.string == "swift")

        // OpenAI Responses API emitting both output_item.added events before arguments.delta and output_item.done.
        let interleavedResponses = """
        data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_r0","name":"read_page"}}

        data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call_r1","name":"search_web"}}

        data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"url\\":\\"https://b.com\\"}"}

        data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"query\\":\\"ios\\"}"}

        data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call"}}

        data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call"}}

        data: {"type":"response.completed"}


        """
        let respHarness = Harness(.openAI, stubs: [
            StubResponse(body: Data(interleavedResponses.utf8)),
            StubResponse(body: Data("data: {\"type\":\"response.output_text.delta\",\"delta\":\"All set.\"}\n\ndata: {\"type\":\"response.completed\"}\n\n".utf8)),
        ])
        let respCalls = Mutex<[AIToolCall]>([])
        let respStream = respHarness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .openAI, modelID: "gpt-5-pro")) { call in
            respCalls.withLock { $0.append(call) }
            return AIToolOutput(content: "ok", summary: call.name)
        }
        let respResult = try await Self.drain(respStream)
        #expect(respResult.text == "All set.")
        let ranResp = respCalls.withLock { $0 }
        #expect(ranResp.count == 2)
        #expect(ranResp.first { $0.id == "call_r0" }?.input["url"]?.string == "https://b.com")
        #expect(ranResp.first { $0.id == "call_r1" }?.input["query"]?.string == "ios")

        // CallCollector directly: empty slot is not closed on new slot, and explicit-end collector never closes on new slot.
        var chatCollector = ProviderAPI.CallCollector(closesOnNewSlot: true)
        #expect(chatCollector.add(.toolStart(index: 0, id: "a", name: "read_page")).isEmpty)
        #expect(chatCollector.add(.toolStart(index: 1, id: "b", name: "search_web")).isEmpty)

        var explicitCollector = ProviderAPI.CallCollector(closesOnNewSlot: false)
        #expect(explicitCollector.add(.toolStart(index: 0, id: "a", name: "read_page")).isEmpty)
        #expect(explicitCollector.add(.toolArguments(index: 0, #"{"url":"https://a.com"}"#)).isEmpty)
        #expect(explicitCollector.add(.toolStart(index: 1, id: "b", name: "search_web")).isEmpty)
        #expect(explicitCollector.add(.toolEnd(index: 0)).map(\.id) == ["a"])
    }

    @Test func fitRetiresStaleImagesAndLongRunsCompactMoreThanOnce() async throws {
        // Unit test fit() retiring older .image turns when images blow past budget.
        var imageTurns: [AITurn] = [.user("Inspect")]
        for i in 0..<8 {
            imageTurns.append(.assistant("", calls: [AIToolCall(id: "c\(i)", name: "read_page", arguments: "{}")]))
            imageTurns.append(.tool(callID: "c\(i)", name: "read_page", content: "ok"))
            imageTurns.append(.image(Self.jpeg))
        }
        AIService.fit(&imageTurns, within: 10_000)
        let remainingImages = imageTurns.filter { if case .image = $0 { true } else { false } }
        let retiredImageNotes = imageTurns.filter { $0 == .user(AIService.outdatedScreenshot) }
        #expect(remainingImages.count == 1)
        #expect(retiredImageNotes.count == 7)

        // End-to-end: a multi-step agent run hits `isTooLong` twice across separate steps and compacts both times.
        let tool = try Fixture.data("anthropic_tool_stream.txt")
        let tooLong = StubResponse(status: 400, headers: ["content-type": "application/json"], body: Data(#"{"error":{"message":"prompt is too long"}}"#.utf8))
        var stubs: [StubResponse] = []
        for _ in 0..<6 { stubs.append(StubResponse(body: tool)) }
        stubs.append(tooLong) // First overflow on step 6 -> compacts!
        for _ in 0..<6 { stubs.append(StubResponse(body: tool)) }
        stubs.append(tooLong) // Second overflow on step 12 -> compacts AGAIN!
        stubs.append(StubResponse(body: Self.anthropicAnswer("Recovered twice.")))

        let harness = Harness(.anthropic, stubs: stubs)
        let stepCounter = Mutex(0)
        let stream = harness.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m"), maxSteps: 20) { _ in
            let n = stepCounter.withLock { $0 += 1; return $0 }
            return AIToolOutput(content: "step \(n) " + String(repeating: "x", count: 5_000), summary: "step \(n)")
        }
        let result = try await Self.drain(stream)
        #expect(result.text.hasSuffix("Recovered twice."))
        #expect(harness.requests.count == 15)

        // Zero-progress isTooLong throws immediately without retrying endlessly.
        let stuck = Harness(.anthropic, stub: tooLong)
        await #expect(throws: AIError.http(status: 400, message: "prompt is too long")) {
            _ = try await Self.drain(stuck.service.agent(system: "Sys", messages: [AIMessage(role: .user, text: "Go")], tools: Self.tools, model: AIModelChoice(provider: .anthropic, modelID: "m")) { _ in
                AIToolOutput(content: "ok", summary: "ok")
            })
        }
        #expect(stuck.requests.count == 1)
    }
}
