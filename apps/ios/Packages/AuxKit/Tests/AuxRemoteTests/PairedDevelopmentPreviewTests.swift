@testable import AuxRemote
import Foundation
import Network
import Synchronization
import Testing

struct PairedDevelopmentPreviewTests {
    @Test func aMacIssuedPreviewOnlyFollowsItsExactChatAndLoopbackService() throws {
        let id = "0123456789abcdef0123456789abcdef"
        let preview = try #require(RemotePairedDevelopmentPreview(json: [
            "id": .string(id), "title": "Checkout", "localURL": "http://localhost:5173",
            "openPath": .string("/sessions/chat_1/previews/\(id)"), "readyURL": "http://localhost:8080",
        ]))
        #expect(preview.belongs(to: "chat_1"))
        #expect(!preview.belongs(to: "chat_2"))
        #expect(preview.readyURL == nil)
        let url = try #require(URL(string: "http://127.0.0.1:5173/cart/one%2Ftwo?q=a%26b#total"))
        let origin = try #require(UUID(uuidString: "ABCDEF00-0000-0000-0000-000000000000"))
        #expect(preview.destination(for: url, origin: origin)?.absoluteString ==
                "http://p-abcdef00-0000-0000-0000-000000000000.preview.localhost/cart/one%2Ftwo?q=a%26b#total")
        #expect(preview.destination(for: URL(string: "http://localhost:5174/cart")!, origin: origin) == nil)
    }

    @Test func anOpaquePushUsesOnlyTheReadyRouteReturnedByItsPairedMac() throws {
        let registration = UUID(), noticeID = UUID()
        let notice = try #require(RemotePreviewNotice(info: ["registrationId": registration.uuidString, "noticeId": noticeID.uuidString,
                                                           "host": "forged", "sessionId": "forged"]))
        #expect(notice.registration == registration)
        #expect(notice.id == noticeID)
        #expect(RemotePreviewNotice(info: ["registrationId": registration.uuidString, "noticeId": "garbage"]) == nil)

        let id = String(repeating: "a", count: 32)
        let ready: JSONValue = ["id": .string(id), "title": "Checkout", "localURL": "http://localhost:5173",
                                "openPath": .string("/sessions/authorized/previews/\(id)"),
                                "readyURL": "http://localhost:5173/cart/item%2Fone?q=%26#total"]
        let target = try #require(RemotePreviewNotice.Target(json: ["available": true, "sessionId": "authorized",
                                                                   "projectId": "project", "preview": ready]))
        #expect(target.project == "project")
        #expect(target.session == "authorized")
        #expect(target.preview.readyURL?.absoluteString == "http://localhost:5173/cart/item%2Fone?q=%26#total")
        #expect(RemotePreviewNotice.Target(json: ["available": true, "sessionId": "unrelated", "projectId": "project", "preview": ready]) == nil)
        #expect(RemotePreviewNotice.Target(json: ["available": false, "sessionId": "authorized", "projectId": "project", "preview": ready]) == nil)
    }

    @Test func concurrentPreviewSocketsShareAuthenticationCloseIndependentlyAndReconnect() async throws {
        let mac = FakeMac()
        let phone = RelayPairingTests.phone()
        try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "Test")

        let wires = Mutex<[SealedMacWire]>([])
        let transport = RemotePreviewTransport(path: "/sessions/chat/previews/0123456789abcdef0123456789abcdef", legacyOpen: {
            Issue.record("The advertised multiplex transport must not open a legacy socket")
            throw CancellationError()
        }, connect: {
            let wire = SealedMacWire(mac: mac, holdUntil: 1)
            wires.withLock { $0.append(wire) }
            return try await RemoteSealedConnection.resume(wire: wire, host: mac.asPaired, identity: phone, custody: .memory(), timeout: 5)
        })

        async let firstOpening = transport.open()
        async let secondOpening = transport.open()
        let (first, second) = try await (firstOpening, secondOpening)
        let shared = try #require(wires.withLock { $0.first })
        #expect(wires.withLock { $0.count == 1 })
        #expect(mac.hellos == 2, "one pairing and one authenticated transport")
        #expect(shared.activePreviews == 2)

        func echo(_ text: String, through stream: any PreviewByteStream) async throws -> Data? {
            try await stream.send(Data(text.utf8))
            let answer = try await stream.receive()
            try await stream.didWriteReceivedBytes()
            return answer
        }
        async let left = echo("first", through: first)
        async let right = echo("second", through: second)
        let responses = try await (left, right)
        #expect(responses.0 == Data("first".utf8) && responses.1 == Data("second".utf8))

        first.close()
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(1)
        while shared.closedPreviews == 0, clock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        #expect(shared.activePreviews == 1)
        #expect(!shared.isClosed)
        #expect(try await echo("still open", through: second) == Data("still open".utf8))

        shared.drop()
        await #expect(throws: (any Error).self) { _ = try await second.receive() }
        let next = try await transport.open()
        #expect(mac.hellos == 3)
        #expect(wires.withLock { $0.count == 2 })
        #expect(try await echo("new peer", through: next) == Data("new peer".utf8))
        await transport.close()
        await #expect(throws: CancellationError.self) { _ = try await transport.open() }
    }

    @Test func anOlderMacStillOpensSeparatePreviewStreams() async throws {
        let opens = Mutex(0)
        let legacy = RemotePreviewTransport(path: "/preview", legacyOpen: {
            opens.withLock { $0 += 1 }
            let socket = PreviewFrameFixture()
            socket.reply(#"{"op":"ready"}"#)
            return try await RemotePreviewByteStream.connect(socket)
        }, connect: nil)
        async let first = legacy.open()
        async let second = legacy.open()
        let streams = try await [first, second]
        #expect(opens.withLock { $0 == 2 })
        streams.forEach { $0.close() }
        await legacy.close()
    }

    @Test func acknowledgmentsWaitForTheConsumerAndBothHalvesCanEnd() async throws {
        let socket = PreviewFrameFixture()
        socket.reply(#"{"op":"ready"}"#)
        let channel = try await RemotePreviewByteStream.connect(socket)
        defer { channel.close() }

        async let sending: Void = channel.send(Data("request".utf8))
        let sent = await socket.nextSent()
        #expect(sent?["op"]?.string == "data")
        #expect(sent?["data"]?.string == "cmVxdWVzdA==")

        socket.reply(#"{"op":"data","data":"cmVzcG9uc2U="}"#)
        #expect(try await channel.receive() == Data("response".utf8))
        try await channel.didWriteReceivedBytes()
        #expect(await socket.nextSent()?["op"]?.string == "ack")

        socket.reply(#"{"op":"ack"}"#)
        try await sending
        try await channel.finish()
        #expect(await socket.nextSent()?["op"]?.string == "end")
        socket.reply(#"{"op":"end"}"#)
        #expect(try await channel.receive() == nil)
    }

    @Test func negotiatedCreditsAllowSeveralChunksBeforeAcknowledgment() async throws {
        let socket = PreviewFrameFixture()
        socket.reply(#"{"op":"ready","window":4}"#)
        let channel = try await RemotePreviewByteStream.connect(socket)
        defer { channel.close() }

        let window = await socket.nextSent()
        #expect(window?["op"]?.string == "window")
        #expect(window?["chunks"]?.int == 4)
        let chunks = (1...4).map { Data("\($0)".utf8) }
        let sending = Task {
            for chunk in chunks { try await channel.send(chunk) }
            try await channel.finish()
        }
        for chunk in chunks {
            let frame = await socket.nextSent()
            #expect(frame?["op"]?.string == "data")
            #expect(frame?["data"]?.string == chunk.base64EncodedString())
            socket.reply(#"{"op":"data","data":"YQ=="}"#)
        }
        for _ in chunks {
            #expect(try await channel.receive() == Data("a".utf8))
            try await channel.didWriteReceivedBytes()
            #expect(await socket.nextSent()?["op"]?.string == "ack")
        }
        for _ in chunks { socket.reply(#"{"op":"ack"}"#) }
        try await sending.value
        #expect(await socket.nextSent()?["op"]?.string == "end")
        socket.reply(#"{"op":"end"}"#)
        #expect(try await channel.receive() == nil)
    }

    @Test func aDuplicateUnacknowledgedHostChunkEndsThePreview() async throws {
        let socket = PreviewFrameFixture()
        socket.reply(#"{"op":"ready"}"#)
        let channel = try await RemotePreviewByteStream.connect(socket)
        defer { channel.close() }
        socket.reply(#"{"op":"data","data":"YQ=="}"#)
        socket.reply(#"{"op":"data","data":"Yg=="}"#)
        #expect(try await channel.receive() == Data("a".utf8))
        await #expect(throws: RemoteError.self) { try await channel.receive() }
    }

    @Test func socksProxyConnectionLimitMatchesPeerCapacityAndAcceptsOverSixtyFourSockets() async throws {
        #expect(RemotePreviewPeer.streamLimit == 64)
        #expect(PreviewSocksProxy.connectionLimit == RemotePreviewTransport.peerLimit * RemotePreviewPeer.streamLimit)
        #expect(PreviewSocksProxy.connectionLimit == 256)

        // Open 70 simultaneous TCP sockets to the proxy (exceeding the old 64 cap) and verify every one receives the
        // SOCKSv5 username/password greeting reply `[5, 2]` rather than being dropped at 64.
        let proxy = try await PreviewSocksProxy.start(host: "p-test.preview.localhost", port: 5173) {
            let socket = PreviewFrameFixture()
            socket.reply(#"{"op":"ready"}"#)
            return try await RemotePreviewByteStream.connect(socket)
        }
        let port = try #require(await proxy.localPort)
        let sockets = (0..<70).map { _ in NWConnection(host: "127.0.0.1", port: port, using: .tcp) }
        defer {
            sockets.forEach { $0.cancel() }
            Task { await proxy.close() }
        }
        let queue = DispatchQueue(label: "org.example.aux.socks-limit-test")
        let greetings = try await withThrowingTaskGroup(of: Data.self, returning: [Data].self) { group in
            for connection in sockets {
                group.addTask {
                    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
                        let settled = Mutex(false)
                        connection.stateUpdateHandler = { state in
                            switch state {
                            case .ready:
                                if settled.withLock({ let was = $0; $0 = true; return !was }) { cont.resume() }
                            case .failed(let error):
                                if settled.withLock({ let was = $0; $0 = true; return !was }) { cont.resume(throwing: error) }
                            case .cancelled:
                                if settled.withLock({ let was = $0; $0 = true; return !was }) { cont.resume(throwing: CancellationError()) }
                            default: break
                            }
                        }
                        connection.start(queue: queue)
                    }
                    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
                        connection.send(content: Data([5, 1, 2]), completion: .contentProcessed { error in
                            if let error { cont.resume(throwing: error) } else { cont.resume() }
                        })
                    }
                    return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, any Error>) in
                        connection.receive(minimumIncompleteLength: 2, maximumLength: 2) { data, _, _, error in
                            if let error { cont.resume(throwing: error) }
                            else if let data { cont.resume(returning: data) }
                            else { cont.resume(throwing: URLError(.networkConnectionLost)) }
                        }
                    }
                }
            }
            var replies: [Data] = []
            for try await reply in group { replies.append(reply) }
            return replies
        }
        #expect(greetings.count == 70)
        #expect(greetings.allSatisfy { $0 == Data([5, 2]) })
    }
}

private struct PreviewFrameFixture: RemoteSocketTransport {
    private let inbox = AsyncThrowingStream<String, any Error>.makeStream()
    private let outbox = AsyncStream<JSONValue>.makeStream()

    func receive() async throws -> String {
        var iterator = inbox.stream.makeAsyncIterator()
        guard let next = try await iterator.next() else { throw URLError(.networkConnectionLost) }
        return next
    }

    func send(_ text: String) async throws { outbox.continuation.yield(json(text)) }

    func close() {
        inbox.continuation.finish()
        outbox.continuation.finish()
    }

    func reply(_ frame: String) { inbox.continuation.yield(frame) }

    func nextSent() async -> JSONValue? {
        var iterator = outbox.stream.makeAsyncIterator()
        return await iterator.next()
    }
}
