import AuxCore
import Foundation
import Network
import Synchronization
import Testing
@testable import AuxLink

@MainActor
@Suite struct LinkClientTests {
    let mac = PairedMac(id: "mac-1", name: "Studio", macPublicKey: Data(count: 65), hosts: ["127.0.0.1"], port: 9, pairedAt: Date(timeIntervalSince1970: 1_748_779_200))

    @Test func startsUnpairedWithoutAMac() {
        let client = LinkClient(deviceName: "Phone", store: MemoryLinkStore())
        #expect(client.state == .unpaired)
        #expect(client.pairedMac == nil)
    }

    @Test func restoresThePairedMac() throws {
        let store = MemoryLinkStore()
        try store.savePairedMac(mac)
        let client = LinkClient(deviceName: "Phone", store: store)
        #expect(client.pairedMac == mac)
        #expect(client.state == .offline(reason: "Not connected yet"))
    }

    @Test func forgetWipesThePairingAndRotatesTheKey() throws {
        let store = MemoryLinkStore()
        try store.savePairedMac(mac)
        let before = try store.loadOrCreateIdentity()
        let client = LinkClient(deviceName: "Phone", store: store)
        client.forget()
        #expect(client.state == .unpaired)
        #expect(client.pairedMac == nil)
        #expect(try store.loadPairedMac() == nil)
        let after = try store.loadOrCreateIdentity()
        #expect(after.phoneID == before.phoneID)
        #expect(after.publicKey != before.publicKey)
    }

    @Test func requestsNeedAPairingAndAConnection() async throws {
        let unpaired = LinkClient(deviceName: "Phone", store: MemoryLinkStore())
        await #expect(throws: LinkError.notPaired) { try await unpaired.closeTab(id: "x") }
        await #expect(throws: LinkError.notPaired) {
            for try await _ in unpaired.sendToAgent(text: "hi", chatID: nil, context: nil) {}
        }
        #expect(await unpaired.favicon(for: URL(string: "https://github.com")!) == nil)

        let store = MemoryLinkStore()
        try store.savePairedMac(mac)
        let offline = LinkClient(deviceName: "Phone", store: store)
        await #expect(throws: LinkError.notConnected) { try await offline.openTab(url: URL(string: "https://a.b")!, spaceID: nil) }
    }

    @Test func connectWithoutAPairingStaysUnpaired() {
        let client = LinkClient(deviceName: "Phone", store: MemoryLinkStore())
        client.connect()
        #expect(client.state == .unpaired)
    }

    @Test func backsOffUpToThirtySeconds() {
        #expect((1 ... 7).map { LinkClient.backoff(afterFailures: $0) } == [1, 2, 4, 8, 16, 30, 30])
    }

    @Test func mapsTurnEvents() throws {
        let decode = { (json: String) in
            try LinkJSON.decoder().decode(TurnEventPayload.self, from: Data(json.utf8)).event
        }
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"text","text":"Hi"}"#) == .textDelta("Hi"))
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"toolStarted","toolID":"1","name":"browser","summary":"Opening"}"#) == .toolStarted(id: "1", name: "browser", summary: "Opening"))
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"toolFinished","toolID":"1","ok":false,"summary":"Nope"}"#) == .toolFinished(id: "1", ok: false, summary: "Nope"))
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"approval","approval":{"id":"a","title":"Buy?","detail":"$4"}}"#) == .approvalRequested(LinkApproval(id: "a", title: "Buy?", detail: "$4")))
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"done"}"#) == .done)
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"error","message":"Boom"}"#) == .failed("Boom"))
        #expect(try decode(#"{"chatID":"c","turnID":"t","kind":"thinking"}"#) == nil)
    }

    @Test func decodesDatesWithAndWithoutFractions() throws {
        let decoder = LinkJSON.decoder()
        let plain = try decoder.decode([Date].self, from: Data(#"["2025-06-01T12:00:00Z","2025-06-01T12:00:00.250Z"]"#.utf8))
        #expect(plain[0] == Date(timeIntervalSince1970: 1_748_779_200))
        #expect(abs(plain[1].timeIntervalSince1970 - 1_748_779_200.25) < 0.001)
    }

    @Test func oversizedPayloadRejectsBeforeSealingSoSubsequentRequestsStayInSync() async throws {
        let fakeMac = try await FakeMac()
        defer { fakeMac.stop() }
        let store = MemoryLinkStore()
        let identity = try store.loadOrCreateIdentity()
        let handshake = try LinkHandshake(
            mode: .pair, identity: identity, phoneName: "Phone",
            macPublicKey: fakeMac.invitation.macPublicKey, secret: fakeMac.invitation.secret
        )
        let endpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: try #require(NWEndpoint.Port(rawValue: fakeMac.port)))
        let (connection, _) = try await LinkConnection.open(
            endpoint: endpoint, handshake: handshake, expectedMacID: fakeMac.macID,
            connectTimeout: 4, handshakeTimeout: 5
        )
        defer { Task { await connection.close() } }

        // Exceed `LinkFrameCodec.maxFrameLength - LinkSecureSession.tagLength` (8 MiB - 16 bytes).
        struct HugeParams: Encodable, Sendable { let blob: String }
        let huge = HugeParams(blob: String(repeating: "a", count: LinkFrameCodec.maxFrameLength))
        await #expect(throws: LinkError.remote(code: "bad_request", message: "That request is too large to send.")) {
            _ = try await connection.request("ping", huge, timeout: 5)
        }

        // Because the oversized payload failed before `session.seal`, the AEAD send counter stayed synchronized.
        let reply = try await connection.request("ping", NoParams(), timeout: 5)
        #expect(String(decoding: reply, as: UTF8.self).contains(#""result":{}"#))
    }

    @Test func pairThrowsKeychainSaveErrorAndLeavesClientUnpaired() async throws {
        let fakeMac = try await FakeMac()
        defer { fakeMac.stop() }
        let store = FailingPairedMacSaveStore()
        let client = LinkClient(deviceName: "Phone", store: store)
        client.useBonjour = false

        await #expect(throws: LinkKeychainError(status: errSecInteractionNotAllowed)) {
            try await client.pair(with: fakeMac.invitation)
        }
        #expect(client.pairedMac == nil)
        #expect(client.state == .unpaired)
    }

    @Test func adoptFailureKeepsBackoffGrowingInsteadOfResettingFailures() async throws {
        // First pair cleanly with a Mac whose `state.snapshot` starts failing once we reconnect.
        let failSnapshot = Mutex(false)
        let fakeMac = try await FakeMac { request in
            if request.method == "state.snapshot", failSnapshot.withLock({ $0 }) {
                return [.send(#"{"id":\#(request.id),"error":{"code":"internal","message":"Snapshot unavailable"}}"#)]
            }
            return nil
        }
        defer { fakeMac.stop() }

        let store = MemoryLinkStore()
        let sleeps = Mutex<[Duration]>([])
        let enoughSleeps = AsyncStream<Void>.makeStream()
        let client = LinkClient(deviceName: "Phone", store: store)
        client.useBonjour = false
        client.sleep = { duration in
            let count = sleeps.withLock { list -> Int in
                list.append(duration)
                return list.count
            }
            if count >= 3 { enoughSleeps.continuation.yield() }
            try await Task.sleep(for: .milliseconds(5))
        }

        try await client.pair(with: fakeMac.invitation)
        #expect(client.state == .connected)
        client.disconnect()

        failSnapshot.withLock { $0 = true }
        client.connect()
        var iterator = enoughSleeps.stream.makeAsyncIterator()
        _ = await iterator.next()
        client.disconnect()

        let recorded = Array(sleeps.withLock { $0 }.prefix(3))
        #expect(recorded == [.seconds(1), .seconds(2), .seconds(4)])
    }

    @Test func cancellingPendingRequestOrRunThrowsCancellationErrorPromptly() async throws {
        let silentStarted = AsyncStream<String>.makeStream()
        let fakeMac = try await FakeMac { request in
            if request.method == "slow.call" || request.method == "agent.send" {
                silentStarted.continuation.yield(request.method)
                return [] // Never replies.
            }
            return nil
        }
        defer { fakeMac.stop() }

        let store = MemoryLinkStore()
        let identity = try store.loadOrCreateIdentity()
        let handshake = try LinkHandshake(
            mode: .pair, identity: identity, phoneName: "Phone",
            macPublicKey: fakeMac.invitation.macPublicKey, secret: fakeMac.invitation.secret
        )
        let endpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: try #require(NWEndpoint.Port(rawValue: fakeMac.port)))
        let (connection, _) = try await LinkConnection.open(
            endpoint: endpoint, handshake: handshake, expectedMacID: fakeMac.macID,
            connectTimeout: 4, handshakeTimeout: 5
        )
        defer { Task { await connection.close() } }
        var iterator = silentStarted.stream.makeAsyncIterator()

        let plainTask = Task { try await connection.request("slow.call", NoParams(), timeout: 30) }
        #expect(await iterator.next() == "slow.call")
        plainTask.cancel()
        await #expect(throws: CancellationError.self) { _ = try await plainTask.value }

        let runTask = Task {
            try await connection.startRun(
                "agent.send", NoParams(), event: "agent.event",
                started: TurnStarted.self, payload: TurnEventPayload.self, timeout: 30
            )
        }
        #expect(await iterator.next() == "agent.send")
        runTask.cancel()
        await #expect(throws: CancellationError.self) { _ = try await runTask.value }
    }
}

private final class FailingPairedMacSaveStore: LinkCredentialStore {
    private let backing = MemoryLinkStore()
    func load(_ item: LinkStoreItem) throws -> Data? { try backing.load(item) }
    func save(_ data: Data, for item: LinkStoreItem) throws {
        if item == .pairedMac { throw LinkKeychainError(status: errSecInteractionNotAllowed) }
        try backing.save(data, for: item)
    }
    func delete(_ item: LinkStoreItem) throws { try backing.delete(item) }
}
