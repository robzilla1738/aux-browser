@testable import AuxRemote
import Foundation
import Synchronization
import Testing

@Suite("MCP app results")
struct RemoteMcpAppTests {
    private static let sampleReceipt = RemoteMcpAppReceipt(id: "preview", details: ["mcpApp": [
        "title": "Preview checklist", "server": "workshop", "origin": "private-to-the-Mac",
        "result": ["isError": false, "content": [["type": "text", "text": "Ready"]]],
    ]])!
    @Test func receiptFollowsTheExactCompletedToolAndPreservesItsText() throws {
        let details: JSONValue = ["mcpApp": [
            "title": "Preview checklist", "server": "workshop", "origin": "private-to-the-Mac",
            "result": ["isError": false, "content": [["type": "text", "text": "<script>Raw text</script>"]]],
        ]]
        var transcript = RemoteTranscript()
        transcript.load([
            .init(role: "user", parts: [.text("Check the preview")]),
            .init(role: "assistant", parts: [
                .toolCall(.init(id: "preview", name: "preview_checklist", arguments: [:])),
                .toolCall(.init(id: "other", name: "other", arguments: [:])),
            ]),
            .init(role: "toolResult", parts: [], toolCallID: "preview", details: details),
        ], running: false)
        let steps = try #require(transcript.items().last?.steps)
        let receipt = try #require(steps.first?.mcpApp)
        #expect(receipt.id == "preview")
        #expect(receipt.title == "Preview checklist")
        #expect(receipt.server == "workshop")
        #expect(receipt.text == "<script>Raw text</script>")
        #expect(steps.last?.mcpApp == nil)
    }

    @Test func showsOrdinaryStructuredOutputButIgnoresFailedReceipts() throws {
        let receipt = try #require(RemoteMcpAppReceipt(id: "call", details: ["mcpApp": [
            "title": "Check", "server": "workshop", "result": ["content": [], "structuredContent": ["ready": true]],
        ]]))
        #expect(receipt.text.contains(#""ready" : true"#))
        #expect(RemoteMcpAppReceipt(id: "call", details: ["mcpApp": [
            "title": "Check", "server": "workshop", "result": ["content": [], "isError": true],
        ]]) == nil)
    }

    @Test func callsRequireSealedChannelAndNeverFallBackToUnsealedRelay() async throws {
        let store = RemotePairStore(service: "org.example.aux.McpAppTest.\(UUID())")
        let fake = FakeServer.make(credentials: signedIn(), pairStore: store) { _ in
            Issue.record("MCP app calls must never fall back to the unsealed HTTP relay")
            return .init(body: [:])
        }
        let host = UUID().uuidString
        var pairingIterator = fake.client.pairingRequests.makeAsyncIterator()
        let app = RemoteMcpApp(client: fake.client, host: host, session: "chat-1", receipt: Self.sampleReceipt)

        let thrown = await #expect(throws: RemoteError.self) {
            _ = try await app.open()
        }
        #expect(thrown?.isPairingRequired == true)
        #expect(fake.requests.isEmpty)
        #expect(await pairingIterator.next() == host)
    }

    @Test func callsRetryTransientErrorsAndRecordBackoffThroughSealedCall() async throws {
        let mac = FakeMac()
        let attempts = Counter()
        let wire = SealedMacWire(mac: mac, holdUntil: 1) { path, _ in
            let n = attempts.next(path)
            if path == "mcp.app.open", n == 1 {
                return .failure(RemoteError(code: "RATE_LIMITED", message: "Slow down"))
            }
            if path == "mcp.app.open" {
                return .success([
                    "server": "workshop", "html": "<html><body>ok</body></html>",
                    "input": ["a": 1], "result": ["ok": true], "tool": ["name": "preview_checklist"],
                ])
            }
            if path == "mcp.app.read", n == 1 {
                return .failure(RemoteError(code: "HOST_RPC_TIMEOUT", message: "Timed out"))
            }
            return .success(["contents": [["uri": "app://item", "text": "hello"]]])
        }
        let connection = try await RemoteSealedConnection.open(
            wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
            secret: mac.secret, custody: .memory(), name: "Test"
        )
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        defer { Task { await channel.close() } }

        let fake = FakeServer.make(credentials: signedIn()) { _ in
            Issue.record("Sealed MCP app calls must never hit the unsealed HTTP relay")
            return .init(body: [:])
        }
        await fake.client.installTestChannel(channel, host: "paired-mac")

        let app = RemoteMcpApp(client: fake.client, host: "paired-mac", session: "chat-1", receipt: Self.sampleReceipt)
        let doc = try await app.open()
        #expect(doc.html == "<html><body>ok</body></html>")
        #expect(wire.calls.filter { $0 == "mcp.app.open" }.count == 2)
        // `note(error, host:)` recorded the RATE_LIMITED refusal on the host's stream-open tracker.
        #expect(await fake.client.relayStreamOpens["paired-mac"]?.sharedChannelHasRoom() == false)

        let resource = try await app.read("app://item")
        #expect(resource["contents"]?[0]?["text"]?.string == "hello")
        #expect(wire.calls.filter { $0 == "mcp.app.read" }.count == 2)
        #expect(fake.sleeps.all.count == 2)
        #expect(fake.requests.isEmpty)
    }
}
