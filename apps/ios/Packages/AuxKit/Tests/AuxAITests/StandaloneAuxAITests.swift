import Foundation
import Synchronization
import Testing
@testable import AuxAI

@Suite("Standalone AuxAI")
struct StandaloneAuxAITests {
    @Test func multiKeyStoreParsingAndRoundTrip() {
        let store = InMemoryKeyStore()
        store.setKeys(["  sk-first ", "sk-second", "sk-first", ""], for: .openAI)
        #expect(store.keys(for: .openAI) == ["sk-first", "sk-second"])
        // Single-key callers continue to read a non-empty string; AIService picks primary first.
        #expect(store.key(for: .openAI) != nil)

        store.setKey("sk-a, sk-b\nsk-c", for: .anthropic)
        #expect(store.keys(for: .anthropic) == ["sk-a", "sk-b", "sk-c"])

        store.setKeys([], for: .anthropic)
        #expect(store.keys(for: .anthropic).isEmpty)
        #expect(store.key(for: .anthropic) == nil)
    }

    @Test func multiKeyFailoverOnAuthAndRateLimit() async throws {
        let key1 = "failover-k1-\(UUID().uuidString)"
        let key2 = "failover-k2-\(UUID().uuidString)"
        let openAISSE = """
        data: {"choices":[{"delta":{"content":"Backup key worked"}}]}

        data: {"usage":{"completion_tokens":12}}

        data: [DONE]

        """
        StubURLProtocol.routes.withLock {
            $0[key1] = [StubResponse(status: 429, headers: ["content-type": "application/json", "Retry-After": "30"], body: Data(#"{"error":{"message":"Rate limit exceeded"}}"#.utf8))]
            $0[key2] = [StubResponse(status: 200, body: Data(openAISSE.utf8))]
        }
        let store = InMemoryKeyStore()
        store.setKeys([key1, key2], for: .openAI)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let service = AIService(keys: store, session: URLSession(configuration: config))

        let first = try await Harness.collect(service.stream(system: "Hi", messages: [.init(role: .user, text: "Ping")], model: .init(provider: .openAI, modelID: "gpt-5")))
        #expect(first == "Backup key worked")
        #expect(StubURLProtocol.captured.withLock { $0[key1]?.count ?? 0 } == 1)
        #expect(StubURLProtocol.captured.withLock { $0[key2]?.count ?? 0 } == 1)

        // Second request skips cooled-down key1 and hits healthy key2 directly.
        let second = try await Harness.collect(service.stream(system: "Hi", messages: [.init(role: .user, text: "Ping again")], model: .init(provider: .openAI, modelID: "gpt-5")))
        #expect(second == "Backup key worked")
        #expect(StubURLProtocol.captured.withLock { $0[key1]?.count ?? 0 } == 1)
        #expect(StubURLProtocol.captured.withLock { $0[key2]?.count ?? 0 } == 2)
    }

    @Test func structuredOutputAndServiceTierRequestBodies() throws {
        let schema: JSONValue = .schema(["ok": .property("boolean", "Status")], required: ["ok"])

        let chatReq = try ProviderAPI.streamRequest(
            provider: .openAI,
            key: "sk-test",
            model: "gpt-5",
            system: "Sys",
            messages: [.init(role: .user, text: "Return JSON")],
            serviceTier: "priority",
            responseFormat: .jsonSchema(name: "status_check", schema: schema, strict: true)
        )
        let chatData = try #require(chatReq.httpBody)
        let chatBody = try #require(try JSONSerialization.jsonObject(with: chatData) as? [String: Any])
        #expect(chatBody["service_tier"] as? String == "priority")
        let chatFormat = try #require(chatBody["response_format"] as? [String: Any])
        #expect(chatFormat["type"] as? String == "json_schema")
        #expect((chatFormat["json_schema"] as? [String: Any])?["name"] as? String == "status_check")

        let respReq = try ProviderAPI.streamRequest(
            provider: .openAI,
            key: "sk-test",
            model: "gpt-6-codex",
            system: "Sys",
            messages: [.init(role: .user, text: "Return JSON")],
            serviceTier: "priority",
            responseFormat: .jsonSchema(name: "status_check", schema: schema, strict: true)
        )
        let respData = try #require(respReq.httpBody)
        let respBody = try #require(try JSONSerialization.jsonObject(with: respData) as? [String: Any])
        #expect(respBody["service_tier"] as? String == "priority")
        let textConfig = try #require(respBody["text"] as? [String: Any])
        let respFormat = try #require(textConfig["format"] as? [String: Any])
        #expect(respFormat["type"] as? String == "json_schema")
        #expect(respFormat["name"] as? String == "status_check")

        let claudeSchemaReq = try ProviderAPI.streamRequest(
            provider: .anthropic,
            key: "sk-ant",
            model: "claude-sonnet-4-6",
            system: "Sys",
            messages: [.init(role: .user, text: "Return JSON")],
            responseFormat: .jsonSchema(name: "status_check", schema: schema, strict: true)
        )
        let claudeData = try #require(claudeSchemaReq.httpBody)
        let claudeBody = try #require(try JSONSerialization.jsonObject(with: claudeData) as? [String: Any])
        let outputConfig = try #require(claudeBody["output_config"] as? [String: Any])
        let claudeFormat = try #require(outputConfig["format"] as? [String: Any])
        #expect(claudeFormat["type"] as? String == "json_schema")
    }

    @Test func liveTelemetryTracksTTFTAndExactUsage() async throws {
        let sse = """
        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Structured "}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"answer."}}

        event: message_delta
        data: {"type":"message_delta","usage":{"output_tokens":19}}

        event: message_stop
        data: {"type":"message_stop"}


        """
        let harness = Harness(.anthropic, stub: StubResponse(body: Data(sse.utf8)))
        let seen = Mutex<[AITurnTelemetry]>([])
        let text = try await Harness.collect(harness.service.stream(
            system: "Sys",
            messages: [.init(role: .user, text: "Hello")],
            model: .init(provider: .anthropic, modelID: "claude-sonnet-4-6"),
            onTelemetry: { stats in seen.withLock { $0.append(stats) } }
        ))
        #expect(text == "Structured answer.")
        let finalStats = try #require(seen.withLock { $0.last })
        #expect(finalStats.ttftMs != nil)
        #expect(finalStats.outputTokens == 19)
        #expect(finalStats.estimated == false)
    }
}
