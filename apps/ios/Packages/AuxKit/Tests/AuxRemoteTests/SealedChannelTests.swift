import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// Calls to a paired Mac share one sealed channel, the way apps/daemon/src/remote/direct-peer.ts keeps calls apart by ID.
@Suite("One sealed channel per Mac")
struct SealedChannelTests {
    @Test func callsShareOneHandshakeAndEachAnswerFindsItsCaller() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 3)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        async let first = channel.call("sessions.get", input: ["n": 1])
        async let second = channel.call("sessions.list", input: ["n": 2])
        async let third = channel.call("projects.list", input: ["n": 3])
        let answers = try await [first, second, third]
        #expect(answers.map { $0["n"]?.int } == [1, 2, 3])
        #expect(answers.map { $0["path"]?.string } == ["sessions.get", "sessions.list", "projects.list"])
        #expect(wire.hellos == 1)
        #expect(await channel.isOpen)
    }

    /// A relay rolled back carries less, and the Mac lists only what its relay carries: Stop goes only on a channel whose
    /// Mac listed it, read once on that channel, so a list from an earlier channel can never send it to a relay that ends
    /// the channel for it.
    @Test func stopGoesOnlyOnAChannelWhoseMacListsIt() async throws {
        let status = { (features: [JSONValue]) -> JSONValue in ["capabilities": ["protocolVersion": 1, "features": .array(features)]] }
        // Each channel is a fresh handshake, so each has its own fake Mac (one takes a pairing secret once).
        func channel(_ wire: SealedMacWire, mac: FakeMac) async throws -> RemoteSealedChannel {
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            return channel
        }
        let mac = FakeMac()
        let carried = SealedMacWire(mac: mac, holdUntil: 1, answers: ["remoteControl.status": status(["dev-server-stop-v1"])])
        let first = try await channel(carried, mac: mac)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(first, host: "test-mac")
        let server = RemoteDevServer(id: "r1", command: "npm run dev", ports: [5173])
        try await client.stopDevServer(server, of: "s1", host: "test-mac")
        try await client.stopDevServer(server, of: "s1", host: "test-mac")
        #expect(carried.calls == ["remoteControl.status", "code.clearScript", "code.clearScript"])
        await first.close()

        let later = FakeMac()
        let rolledBack = SealedMacWire(mac: later, holdUntil: 1, answers: ["remoteControl.status": status([])])
        let second = try await channel(rolledBack, mac: later)
        await client.installTestChannel(second, host: "test-mac")
        await #expect(throws: RemoteControl.notOffered) { try await client.stopDevServer(server, of: "s1", host: "test-mac") }
        #expect(rolledBack.calls == ["remoteControl.status"])
        #expect(await second.isOpen)
        await second.close()
    }

    @Test func anEstablishedRelayKeepsAnsweringDuringAnUnavailableDirectUpgrade() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let relay = RemoteSealedChannel(connection: connection)
        await relay.start()
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(relay, host: "test-mac")
        let working = try #require(try await client.rpcChannel(host: "test-mac"))
        #expect(working === relay)
        let answer = try await working.call("sessions.list", input: ["n": 1])
        #expect(answer["n"]?.int == 1)
        await relay.close()
    }

    @Test func aChannelThatDropsFailsWhatWasWaitingAndClosesForGood() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 2)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let waiting = Task { try await channel.call("sessions.get", input: [:]) }
        try await Task.sleep(for: .milliseconds(30))
        wire.drop()
        await #expect(throws: (any Error).self) { try await waiting.value }
        #expect(await channel.isOpen == false)
        await #expect(throws: (any Error).self) { try await channel.call("sessions.list", input: [:]) }
    }

    @Test func aReadThatGoesUnansweredTimesOutByItselfAndTheSharedChannelAnswersOthers() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 2)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        do {
            _ = try await channel.call("sessions.get", input: [:], deadline: .milliseconds(60))
            Issue.record("an unanswered read should fail")
        } catch let error as RemoteError {
            #expect(error.code == "HOST_RPC_TIMEOUT")
        }
        #expect(await channel.isOpen)
        let answer = try await channel.call("sessions.list", input: ["n": 2], deadline: .seconds(1))
        #expect(answer["n"]?.int == 2)
        #expect(await channel.isOpen)
        await channel.close()
    }

    @Test func consecutiveTimeoutsWithNoInboundFramesRetireAZombieChannel() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 99)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        for _ in 0..<2 {
            do {
                _ = try await channel.call("sessions.get", input: [:], deadline: .milliseconds(40))
                Issue.record("unanswered call should time out")
            } catch let error as RemoteError {
                #expect(error.code == "HOST_RPC_TIMEOUT")
            }
        }
        #expect(await channel.accepts == false)
        #expect(await channel.isOpen == false)
    }

    @Test func anUnansweredForegroundPreviewLookupLeavesTheSharedChannelOpen() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 2)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let account = RemoteUser(id: "account", email: "fixture@example.test")
        let store = MemoryRemoteCredentialStore(.init(user: account, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture))
        let client = RemoteControl(store: store)
        await client.installTestChannel(channel, host: "test-mac")
        let notice = try #require(RemotePreviewNotice(info: ["registrationId": UUID().uuidString, "noticeId": UUID().uuidString]))
        #expect(await client.connectedTarget(of: notice, account: account.id, host: "test-mac") == nil)
        #expect(await channel.isOpen)
        let answer = try await channel.call("sessions.list", input: ["n": 1], deadline: .seconds(1))
        #expect(answer["n"]?.int == 1)
        await channel.close()
    }

    @Test func concurrentStreamSendsReachTheWireInNonceOrder() async throws {
        let mac = FakeMac()
        let backing = SealedMacWire(mac: mac, holdUntil: 1)
        let wire = DelayingSealedWire(backing: backing)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let firstStream = RemoteSealedSocketTransport(connection: connection, id: "first", path: "/sessions/test/live-view")
        let secondStream = RemoteSealedSocketTransport(connection: connection, id: "second", path: "/sessions/test/live-view")
        let first = Task { try await firstStream.send(#"{"op":"first"}"#) }
        try await Task.sleep(for: .milliseconds(20))
        let second = Task { try await secondStream.send(#"{"op":"second"}"#) }
        try await first.value
        try await second.value
        #expect(wire.sealedOrder == ["first", "second"])
        await connection.close()
    }

    @Test func aSilentLiveViewClosesOnlyItsDedicatedConnection() async throws {
        let mac = FakeMac(), phone = RelayPairingTests.phone()
        let rpcWire = SealedMacWire(mac: mac, holdUntil: 1)
        let rpcConnection = try await RemoteSealedConnection.open(wire: rpcWire, host: mac.asPaired, identity: phone,
                                                                  secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: rpcConnection)
        await channel.start()
        let liveWire = SealedMacWire(mac: mac, holdUntil: 1)
        let liveConnection = try await RemoteSealedConnection.resume(wire: liveWire, host: mac.asPaired, identity: phone,
                                                                     custody: .memory(), timeout: 5)
        let stream = RemoteSealedSocketTransport(connection: liveConnection, id: "live", path: "/sessions/test/live-view")
        do {
            _ = try await RemoteControl.streamFrame(over: stream, since: 0, prefer: .mac, timeout: .milliseconds(50))
            Issue.record("A silent stream should time out")
        } catch let error as RemoteError {
            #expect(error.code == "HOST_RPC_TIMEOUT")
        }
        let reply = try await channel.call("sessions.list", input: ["n": 1], deadline: .seconds(1))
        #expect(reply["n"]?.int == 1)
        #expect(await channel.isOpen)
        #expect(liveWire.isClosed)
        await channel.close()
    }

    @Test func aConnectedForegroundLookupUsesTheSealedMacsExactPreviewDestination() async throws {
        let mac = FakeMac(), previewID = String(repeating: "a", count: 32)
        let wire = SealedMacWire(mac: mac, holdUntil: 1, answers: ["remoteControl.previewAlerts": [
            "available": true, "sessionId": "chosen-chat", "projectId": "project",
            "preview": ["id": .string(previewID), "title": "Fixture", "localURL": "http://localhost:5173",
                        "readyURL": "http://localhost:5173/ready", "openPath": .string("/sessions/chosen-chat/previews/\(previewID)")],
        ]])
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let account = RemoteUser(id: "account", email: "fixture@example.test")
        let store = MemoryRemoteCredentialStore(.init(user: account, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture))
        // Exercise the reply winning the race even when scheduling the fixture takes longer than the deadline.
        let (timer, clock) = AsyncStream<Void>.makeStream()
        defer { clock.finish() }
        let client = RemoteControl(store: store, sleep: { duration in
            #expect(duration == .milliseconds(350))
            var ticks = timer.makeAsyncIterator()
            _ = await ticks.next()
        })
        await client.installTestChannel(channel, host: "test-mac")
        let notice = try #require(RemotePreviewNotice(info: ["registrationId": UUID().uuidString, "noticeId": UUID().uuidString,
                                                           "sessionId": "other-chat", "host": "other-mac"]))
        #expect(await client.connectedTarget(of: notice, account: "other-account", host: "test-mac") == nil)
        let resolved = try #require(await client.connectedTarget(of: notice, account: account.id, host: "test-mac"))
        #expect(resolved.session == "chosen-chat" && resolved.project == "project")
        #expect(resolved.preview.readyURL?.path() == "/ready")
        #expect(wire.hellos == 1)
        await channel.close()
    }

    @Test func aRetiredChannelFinishesWhatItHasThenCloses() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        _ = try await channel.call("sessions.get", input: ["n": 1])
        await channel.retire()
        #expect(await channel.accepts == false)
        #expect(await eventually { wire.isClosed })
    }

    @Test func anIdleChannelClosesItself() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection, idleTimeout: .milliseconds(50))
        await channel.start()
        _ = try await channel.call("sessions.get", input: [:])
        #expect(await eventually { await channel.isOpen == false && wire.isClosed })
    }

    @Test func closingOneHostsChannelLeavesOtherHostsOpenAndEpochsIntact() async throws {
        func openChannel() async throws -> (RemoteSealedChannel, SealedMacWire) {
            let mac = FakeMac()
            let wire = SealedMacWire(mac: mac, holdUntil: 1)
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            return (channel, wire)
        }

        let (channelA, wireA) = try await openChannel()
        let (channelB, wireB) = try await openChannel()
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channelA, host: "mac-a")
        await client.installTestChannel(channelB, host: "mac-b")

        let epochABefore = await client.channelEpoch(for: "mac-a")
        let epochBBefore = await client.channelEpoch(for: "mac-b")

        await client.closeChannels(host: "mac-a")

        #expect(await eventually { await channelA.isOpen == false && wireA.isClosed })
        #expect(await channelB.isOpen)
        #expect(!wireB.isClosed)
        #expect(await client.channelEpoch(for: "mac-a") != epochABefore)
        #expect(await client.channelEpoch(for: "mac-b") == epochBBefore)

        let reply = try await channelB.call("sessions.list", input: ["ok": true])
        #expect(reply["ok"]?.bool == true)
        await client.closeChannels()
        #expect(await eventually { await channelB.isOpen == false && wireB.isClosed })
    }
}

/// The chat and list streams ride the call channel, each a substream by its own id, as the Mac and the relay keep them.
@Suite("Streams on the shared channel")
struct SharedStreamTests {
    private static func channel(_ wire: SealedMacWire, mac: FakeMac, streamSilence: Duration = .seconds(45)) async throws -> RemoteSealedChannel {
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection, streamSilence: streamSilence)
        await channel.start()
        return channel
    }

    @Test func aStreamAndCallsShareOneHandshake() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let channel = try await Self.channel(wire, mac: mac)
        let stream = try await channel.openStream(path: "/ws/event-bus?pattern=session:created")
        #expect(try await stream.receive() == #"{"op":"ready"}"#)
        let answer = try await channel.call("sessions.list", input: ["n": 1], deadline: .seconds(1))
        #expect(answer["n"]?.int == 1)
        #expect(wire.hellos == 1)
        stream.close()
        #expect(await eventually { wire.closedPreviews == 1 })
        #expect(await channel.isOpen)
        await channel.close()
    }

    @Test func aChannelHoldingItsShareOfStreamsSendsTheNextElsewhere() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let channel = try await Self.channel(wire, mac: mac)
        for index in 0..<RemoteSealedChannel.streamLimit {
            _ = try await channel.openStream(path: "/agents/chat/s\(index)")
        }
        #expect(await channel.takesStream == false)
        await #expect(throws: RemoteSealedChannel.notSent) { _ = try await channel.openStream(path: "/agents/chat/more") }
        #expect(await channel.accepts)
        await channel.close()
    }

    /// The relay ends a channel past 30 stream opens a minute from the account; the shared channel stops taking them at
    /// 20, so the rest go on connections of their own, and takes them again as the minute moves on.
    @Test func theSharedChannelLeavesTheRelaysOpenLimitWellAlone() {
        var opens = RelayStreamOpens()
        let start = ContinuousClock.now
        for index in 0..<RelayStreamOpens.sharedBudget {
            let at = start + .milliseconds(index * 100)
            #expect(opens.sharedChannelHasRoom(at: at))
            opens.record(at: at)
        }
        #expect(!opens.sharedChannelHasRoom(at: start + .seconds(30)))
        #expect(opens.sharedChannelHasRoom(at: start + .seconds(81)))

        // A refusal from the relay means it counted more than these: the shared channel steps aside 10 s, then 20 s
        // if the relay refuses again, and so on up to its minute.
        var refused = RelayStreamOpens()
        refused.record(at: start)
        refused.refused(at: start + .seconds(10))
        #expect(!refused.sharedChannelHasRoom(at: start + .seconds(19)))
        #expect(refused.sharedChannelHasRoom(at: start + .seconds(20)))
        refused.refused(at: start + .seconds(21))
        #expect(!refused.sharedChannelHasRoom(at: start + .seconds(40)))
        #expect(refused.sharedChannelHasRoom(at: start + .seconds(41)))
    }

    /// A stream that went quiet because nothing at all came in on its channel takes the channel down with it, so the
    /// next call and stream start on a fresh connection instead of a dead one.
    @Test func aQuietStreamOnASilentChannelEndsTheChannel() async throws {
        let mac = FakeMac()
        let quiet = try await Self.channel(SealedMacWire(mac: mac, holdUntil: 1), mac: mac, streamSilence: .milliseconds(60))
        let stream = try await quiet.openStream(path: "/agents/chat/s1")
        _ = try await stream.receive()
        try await Task.sleep(for: .milliseconds(120))
        stream.close()
        #expect(await eventually { await quiet.isOpen == false })

        let otherMac = FakeMac()
        let lively = try await Self.channel(SealedMacWire(mac: otherMac, holdUntil: 1), mac: otherMac, streamSilence: .seconds(5))
        let other = try await lively.openStream(path: "/agents/chat/s2")
        _ = try await other.receive()
        other.close()
        try await Task.sleep(for: .milliseconds(30))
        #expect(await lively.isOpen)
        await lively.close()
    }
}

extension RemoteControl {
    func installTestChannel(_ channel: RemoteSealedChannel, host: String) {
        rpcChannels[host] = channel
    }
}

/// A Mac on the far side of one sealed channel: it shakes hands through `FakeMac.Peer`, then answers each call with
/// its own path and input, holding answers until `holdUntil` calls have come in and sending them back newest first.
final class SealedMacWire: RemoteWire, @unchecked Sendable {
    private struct State {
        var inbox: [Data] = []
        var held: [(id: String, path: String, input: JSONValue)] = []
        var received: UInt64 = 0
        var sent: UInt64 = 0
        var handshakeFrames = 0
        var previewIDs = Set<String>()
        var closedPreviews = 0
        var closed = false
        var dropped = false
        var calls: [String] = []
    }
    private let mac: FakeMac
    private let peer: FakeMac.Peer
    private let holdUntil: Int
    private let answers: [String: JSONValue]
    private let onCall: (@Sendable (String, JSONValue) -> Result<JSONValue, RemoteError>)?
    private let phoneID = Mutex("")
    private let state = Mutex(State())

    init(mac: FakeMac, holdUntil: Int, answers: [String: JSONValue] = [:],
         onCall: (@Sendable (String, JSONValue) -> Result<JSONValue, RemoteError>)? = nil) {
        self.mac = mac
        peer = FakeMac.Peer(mac: mac)
        self.holdUntil = holdUntil
        self.answers = answers
        self.onCall = onCall
    }

    var hellos: Int { mac.hellos }
    var isClosed: Bool { state.withLock { $0.closed } }
    var activePreviews: Int { state.withLock { $0.previewIDs.count } }
    var closedPreviews: Int { state.withLock { $0.closedPreviews } }
    var calls: [String] { state.withLock { $0.calls } }
    func drop() { state.withLock { $0.dropped = true } }

    func send(_ data: Data) async throws {
        if state.withLock({ $0.handshakeFrames < 2 }) {
            if let value = try? JSONDecoder().decode(JSONValue.self, from: data), let device = value["deviceId"]?.string { phoneID.withLock { $0 = device } }
            state.withLock { $0.handshakeFrames += 1 }
            if let answer = try peer.receive(data) { state.withLock { $0.inbox.append(answer) } }
            return
        }
        guard let keys = peer.keys else { throw URLError(.badServerResponse) }
        let outer = try JSONDecoder().decode(RemoteWireHeader.self, from: data)
        let bytes = try #require(Data(base64URL: outer.frame))
        let counter = state.withLock { state in defer { state.received += 1 }; return state.received }
        let box = try ChaChaPoly.SealedBox(nonce: nonce(counter), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let opened = try ChaChaPoly.open(box, using: keys.clientToHost, authenticating: aad(outer, role: "client"))
        let request = try JSONDecoder().decode(JSONValue.self, from: opened)
        if outer.ch == "ws" {
            if outer.path.hasSuffix("/live-view") { return }
            try handlePreview(outer, request: request, keys: keys)
            return
        }
        let ready = state.withLock { state -> [(id: String, path: String, input: JSONValue)] in
            state.calls.append(outer.path)
            state.held.append((outer.id, outer.path, request["payload"] ?? .null))
            guard state.held.count >= holdUntil else { return [] }
            defer { state.held = [] }
            return state.held.reversed()
        }
        for call in ready {
            if let onCall {
                switch onCall(call.path, call.input) {
                case .success(let value):
                    try deliver(ch: "rpc", id: call.id, path: call.path, direction: "res", payload: value, keys: keys)
                case .failure(let error):
                    let err: JSONValue = ["code": error.code.map(JSONValue.string) ?? .null, "message": .string(error.message)]
                    try deliver(ch: "rpc", id: call.id, path: call.path, direction: "res", payload: .null, error: err, keys: keys)
                }
            } else {
                var answer = answers[call.path] ?? call.input
                if case .object(var fields) = answer { fields["path"] = .string(call.path); answer = .object(fields) }
                try deliver(ch: "rpc", id: call.id, path: call.path, direction: "res", payload: answer, keys: keys)
            }
        }
    }

    private func handlePreview(_ outer: RemoteWireHeader, request: JSONValue, keys: RemoteSealedKeys) throws {
        func frame(_ value: JSONValue) throws {
            try deliver(ch: "ws", id: outer.id, path: outer.path, direction: "frame", payload: value, keys: keys)
        }
        switch outer.dir {
        case "open":
            state.withLock { _ = $0.previewIDs.insert(outer.id) }
            try frame(["op": "ready"])
        case "close":
            state.withLock {
                if $0.previewIDs.remove(outer.id) != nil { $0.closedPreviews += 1 }
            }
        case "frame":
            guard state.withLock({ $0.previewIDs.contains(outer.id) }) else { throw URLError(.badServerResponse) }
            let message = request["payload"] ?? .null
            switch message["op"]?.string {
            case "data":
                try frame(["op": "ack"])
                try frame(message)
            case "ack": break
            case "end": try frame(["op": "end"])
            default: throw URLError(.badServerResponse)
            }
        default:
            throw URLError(.badServerResponse)
        }
    }

    private func deliver(ch: String, id: String, path: String, direction: String, payload: JSONValue, error: JSONValue? = nil, keys: RemoteSealedKeys) throws {
        let header = RemoteWireHeader(ch: ch, id: id, dir: direction, path: path, frame: "")
        var fields: [String: JSONValue] = ["ch": .string(ch), "id": .string(id), "dir": .string(direction), "path": .string(path)]
        if let error { fields["error"] = error } else { fields["payload"] = payload }
        let body = try JSONEncoder().encode(JSONValue.object(fields))
        let out = state.withLock { state in defer { state.sent += 1 }; return state.sent }
        let sealed = try ChaChaPoly.seal(body, using: keys.hostToClient, nonce: nonce(out), authenticating: aad(header, role: "host"))
        let frame = RemoteWireHeader(ch: ch, id: id, dir: direction, path: path,
                                     frame: (Data(sealed.ciphertext) + Data(sealed.tag)).base64URL)
        let encoded = try JSONEncoder().encode(frame)
        state.withLock { $0.inbox.append(encoded) }
    }

    func receive() async throws -> Data {
        while true {
            let next: Data? = try state.withLock { state in
                if state.closed || state.dropped { throw URLError(.networkConnectionLost) }
                return state.inbox.isEmpty ? nil : state.inbox.removeFirst()
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func close() { state.withLock { $0.closed = true } }

    private func aad(_ header: RemoteWireHeader, role: String) throws -> Data {
        try remoteSealedAAD(hostID: mac.hostID, phoneID: phoneID.withLock { $0 }, accountID: mac.accountID, role: role,
                            ch: header.ch, id: header.id, dir: header.dir, path: header.path)
    }

    private func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
        var bytes = Data(repeating: 0, count: 4)
        var number = counter.bigEndian
        withUnsafeBytes(of: &number) { bytes.append(contentsOf: $0) }
        return try ChaChaPoly.Nonce(data: bytes)
    }
}

/// Records the order sealed frames reach the transport, delaying the first duplex frame long enough for an unchained
/// second one to pass it.
final class DelayingSealedWire: RemoteWire, @unchecked Sendable {
    private let backing: SealedMacWire
    private let state = Mutex((sealed: 0, order: [String]()))

    init(backing: SealedMacWire) { self.backing = backing }
    var sealedOrder: [String] { state.withLock { $0.order } }

    func send(_ data: Data) async throws {
        let number = state.withLock { state in defer { state.sealed += 1 }; return state.sealed }
        // The two handshake frames go straight through. After them, hold the first stream frame: without the
        // connection's write chain the second frame reaches the backing transport before it.
        guard number >= 2 else {
            try await backing.send(data)
            return
        }
        let outer = try JSONDecoder().decode(RemoteWireHeader.self, from: data)
        if number == 2 { try await Task.sleep(for: .milliseconds(100)) }
        state.withLock { $0.order.append(outer.id) }
        try await backing.send(data)
    }

    func receive() async throws -> Data { try await backing.receive() }
    func close() { backing.close() }
}

@Suite("Coding CLI status")
struct CLIStatusTests {
    @Test func theMacsStatusFrameReadsAsRetriesLimitsAndContext() throws {
        let text = #"{"op":"cliStatus","protocolVersion":1,"sessionId":"r_1","status":{"provider":"claude-code","retry":{"attempt":2,"maxAttempts":5,"retryAt":"2026-11-20T10:00:00Z","message":"Overloaded"},"limits":[{"id":"5h","kind":"session","label":"5-hour","usedPercent":63.5,"resetsAt":"2026-11-20T12:00:00Z"}],"context":{"used":84000,"size":200000,"modelId":"opus"},"title":null,"updatedAt":"2026-11-20T09:59:00Z"}}"#
        guard case .cliStatus(let status) = try #require(RemoteChatFrame(text: text)) else { Issue.record("not a status frame"); return }
        #expect(status.provider == "claude-code")
        #expect(status.retry?.attempt == 2 && status.retry?.maxAttempts == 5 && status.retry?.message == "Overloaded")
        #expect(status.limits.first?.label == "5-hour" && status.limits.first?.usedPercent == 63.5)
        #expect(status.context?.fraction == 0.42)
    }

    @Test func aStatusWithNothingInItIsEmpty() throws {
        let frame = RemoteChatFrame(text: #"{"op":"cliStatus","sessionId":"r_1","status":{"provider":"openai-codex","retry":null,"limits":null,"context":null}}"#)
        guard case .cliStatus(let status) = try #require(frame) else { Issue.record("not a status frame"); return }
        #expect(status.isEmpty)
    }
}

@Suite("Segmented sealed RPC responses and agent instructions")
struct SegmentedRpcAndInstructionsTests {
    @Test func segmentedRpcResponseReassemblesOver10MiBAndInterleavesWithConcurrentCalls() async throws {
        let mac = FakeMac()
        let bigHtml = String(repeating: "<section>aux-mcp-app</section>", count: 350_000) // ~10.5 MiB
        let wire = SegmentedMacWire(mac: mac, chunkBytes: 512 * 1024) { id, path, request in
            if path == "mcp.app.open" {
                #expect(request["seg"]?.bool == true)
                return .segmented(["server": "demo", "html": .string(bigHtml), "input": [:], "result": ["content": []], "tool": ["name": "chart"]])
            }
            return .single(["ok": true, "id": .string(id)])
        }
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()

        async let big = channel.call("mcp.app.open", input: ["sessionId": "s1", "toolCallId": "t1"])
        async let small = channel.call("sessions.list", input: [:])
        let (opened, listed) = try await (big, small)
        #expect(opened["server"]?.string == "demo")
        #expect(opened["html"]?.string == bigHtml)
        #expect(listed["ok"]?.bool == true)
        #expect(wire.sentChunkCount >= 20)
        #expect(await channel.isOpen)
        await channel.close()
    }

    @Test func segmentedRpcRefreshesInactivityDeadlineAcrossSlowChunks() async throws {
        let mac = FakeMac()
        let wire = SegmentedMacWire(mac: mac, chunkBytes: 64, chunkDelay: .milliseconds(120)) { _, _, _ in
            .segmented(["text": .string(String(repeating: "a", count: 300))])
        }
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()

        // Total streaming duration (~600 ms) exceeds the 400 ms per-chunk inactivity deadline, yet succeeds because each chunk refreshes it.
        let answer = try await channel.call("mcp.app.open", input: [:], deadline: .milliseconds(400))
        #expect(answer["text"]?.string?.count == 300)
        #expect(wire.sentChunkCount >= 4)
        #expect(await channel.isOpen)
        await channel.close()
    }

    @Test func malformedOutOfOrderAndMixedSegmentsFailClosed() async throws {
        // Out-of-order segment (i=1 before i=0) fails closed.
        do {
            let mac = FakeMac()
            let wire = SegmentedMacWire(mac: mac, chunkBytes: 64) { id, path, _ in
                .rawFrames([
                    ["ch": "rpc", "id": .string(id), "dir": "res", "path": .string(path),
                     "seg": ["i": 1, "n": 2, "data": .string(Data("abc".utf8).base64EncodedString())]]
                ])
            }
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            await #expect(throws: (any Error).self) {
                _ = try await channel.call("mcp.app.open", input: [:])
            }
            #expect(await channel.isOpen == false)
        }

        // Mixing segmented frame followed by unsegmented frame for the same call ID fails closed.
        do {
            let mac = FakeMac()
            let wire = SegmentedMacWire(mac: mac, chunkBytes: 64) { id, path, _ in
                .rawFrames([
                    ["ch": "rpc", "id": .string(id), "dir": "res", "path": .string(path),
                     "seg": ["i": 0, "n": 2, "data": .string(Data("{\"ch\":\"rpc\"".utf8).base64EncodedString())]],
                    ["ch": "rpc", "id": .string(id), "dir": "res", "path": .string(path), "payload": ["ok": true]]
                ])
            }
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            await #expect(throws: (any Error).self) {
                _ = try await channel.call("mcp.app.open", input: [:])
            }
            #expect(await channel.isOpen == false)
        }

        // Segment count > maxSegmentedChunks (144) fails closed.
        do {
            let mac = FakeMac()
            let wire = SegmentedMacWire(mac: mac, chunkBytes: 64) { id, path, _ in
                .rawFrames([
                    ["ch": "rpc", "id": .string(id), "dir": "res", "path": .string(path),
                     "seg": ["i": 0, "n": 145, "data": .string(Data("x".utf8).base64EncodedString())]]
                ])
            }
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            await #expect(throws: (any Error).self) {
                _ = try await channel.call("mcp.app.open", input: [:])
            }
            #expect(await channel.isOpen == false)
        }

        // Non-integer segment index (fractional float like 0.4) fails closed instead of rounding to 0.
        do {
            let mac = FakeMac()
            let wire = SegmentedMacWire(mac: mac, chunkBytes: 64) { id, path, _ in
                .rawFrames([
                    ["ch": "rpc", "id": .string(id), "dir": "res", "path": .string(path),
                     "seg": ["i": .number(0.4), "n": 2, "data": .string(Data("x".utf8).base64EncodedString())]]
                ])
            }
            let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                                   secret: mac.secret, custody: .memory(), name: "Test")
            let channel = RemoteSealedChannel(connection: connection)
            await channel.start()
            await #expect(throws: (any Error).self) {
                _ = try await channel.call("mcp.app.open", input: [:])
            }
            #expect(await channel.isOpen == false)
        }
    }

    @Test func lateChunksForTimedOutCallAreIgnoredWithoutKillingChannel() async throws {
        let mac = FakeMac()
        let wire = SegmentedMacWire(mac: mac, chunkBytes: 64, chunkDelay: .milliseconds(90)) { _, path, _ in
            if path == "mcp.app.open" {
                return .segmented(["text": .string(String(repeating: "x", count: 200))])
            }
            return .single(["alive": true])
        }
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()

        do {
            _ = try await channel.call("mcp.app.open", input: [:], deadline: .milliseconds(35))
            Issue.record("expected timeout before first chunk")
        } catch let error as RemoteError {
            #expect(error.code == "HOST_RPC_TIMEOUT")
        }
        // Wait for late chunks to arrive and be cleanly discarded, then verify another RPC still succeeds.
        try await Task.sleep(for: .milliseconds(350))
        let followUp = try await channel.call("sessions.list", input: [:], deadline: .seconds(1))
        #expect(followUp["alive"]?.bool == true)
        #expect(await channel.isOpen)
        await channel.close()
    }

    @Test func agentInstructionsParseAndFormatPreserveDesktopPreamble() {
        let seeded = "# Instructions\n\n<!-- Your standing instructions for your agent: how you like things done. Write them here or in Settings › Agent. -->\n"
        let parsedSeed = RemoteAgentInstructions.parse(seeded)
        #expect(parsedSeed.body.isEmpty)
        #expect(parsedSeed.preamble == "# Instructions\n\n<!-- Your standing instructions for your agent: how you like things done. Write them here or in Settings › Agent. -->\n\n")
        #expect(parsedSeed.formatted(text: "Be brief.\n") == "\(parsedSeed.preamble)Be brief.\n")
        #expect(parsedSeed.formatted(text: "   ") == parsedSeed.preamble)

        let empty = RemoteAgentInstructions.parse("")
        #expect(empty.preamble == RemoteAgentInstructions.defaultPreamble)
        #expect(empty.body.isEmpty)
        #expect(empty.formatted(text: "Lead with the answer.") == "# Agent Rules\n\nLead with the answer.\n")

        let custom = "# My Rules\r\n\r\n<!-- note -->\r\nKeep it concise.\r\n\r\n## Code\r\nUse Swift.\r\n"
        let parsedCustom = RemoteAgentInstructions.parse(custom)
        #expect(parsedCustom.preamble == "# My Rules\n\n<!-- note -->\n\n")
        #expect(parsedCustom.body == "Keep it concise.\n\n## Code\nUse Swift.")

        // Heading without trailing newline is body text (matches desktop PREAMBLE regex `#[^\n]*\n`).
        let noNewlineHeading = RemoteAgentInstructions.parse("# Only line")
        #expect(noNewlineHeading.preamble == RemoteAgentInstructions.defaultPreamble)
        #expect(noNewlineHeading.body == "# Only line")
    }

    @Test func contextFileProceduresRoundTripAndRetryQueriesIncludeReadContextFile() async throws {
        #expect(RemoteControl.queries.contains("settings.readContextFile"))
        let saved = Mutex("# Instructions\n\n<!-- seeded -->\n")
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1) { path, input in
            switch path {
            case "settings.readContextFile":
                #expect(input["fileName"]?.string == "AGENTS.md")
                return .success(["content": .string(saved.withLock { $0 })])
            case "settings.writeContextFile":
                #expect(input["fileName"]?.string == "AGENTS.md")
                if let content = input["content"]?.string { saved.withLock { $0 = content } }
                return .success(["success": true])
            default:
                return .success([:])
            }
        }
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "mac-1")

        let loaded = try await client.agentInstructions(host: "mac-1")
        #expect(loaded.body.isEmpty)
        try await client.saveAgentInstructions(loaded, text: "Prefer concise bullet answers.", host: "mac-1")
        let reloaded = try await client.agentInstructions(host: "mac-1")
        #expect(reloaded.preamble == "# Instructions\n\n<!-- seeded -->\n\n")
        #expect(reloaded.body == "Prefer concise bullet answers.")
        await channel.close()
    }
}

private final class SegmentedMacWire: RemoteWire, @unchecked Sendable {
    enum Reply: Sendable {
        case single(JSONValue)
        case segmented(JSONValue)
        case rawFrames([JSONValue])
    }

    private struct State {
        var handshakeFrames = 0
        var received: UInt64 = 0
        var sent: UInt64 = 0
        var inbox: [Data] = []
        var closed = false
        var chunkCount = 0
    }

    private let mac: FakeMac
    private let peer: FakeMac.Peer
    private let phoneID = Mutex("")
    private let state = Mutex(State())
    private let chunkBytes: Int
    private let chunkDelay: Duration?
    private let respond: @Sendable (String, String, JSONValue) -> Reply

    init(mac: FakeMac, chunkBytes: Int, chunkDelay: Duration? = nil,
         respond: @escaping @Sendable (String, String, JSONValue) -> Reply) {
        self.mac = mac
        self.peer = FakeMac.Peer(mac: mac)
        self.chunkBytes = chunkBytes
        self.chunkDelay = chunkDelay
        self.respond = respond
    }

    var sentChunkCount: Int { state.withLock { $0.chunkCount } }

    func send(_ data: Data) async throws {
        if state.withLock({ $0.handshakeFrames < 2 }) {
            if let value = try? JSONDecoder().decode(JSONValue.self, from: data), let device = value["deviceId"]?.string {
                phoneID.withLock { $0 = device }
            }
            state.withLock { $0.handshakeFrames += 1 }
            if let answer = try peer.receive(data) { state.withLock { $0.inbox.append(answer) } }
            return
        }
        guard let keys = peer.keys else { throw URLError(.badServerResponse) }
        let outer = try JSONDecoder().decode(RemoteWireHeader.self, from: data)
        let bytes = try #require(Data(base64URL: outer.frame))
        let counter = state.withLock { state in defer { state.received += 1 }; return state.received }
        let box = try ChaChaPoly.SealedBox(nonce: nonce(counter), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let opened = try ChaChaPoly.open(box, using: keys.clientToHost, authenticating: aad(outer, role: "client"))
        let request = try JSONDecoder().decode(JSONValue.self, from: opened)
        let reply = respond(outer.id, outer.path, request)
        Task {
            do {
                switch reply {
                case .single(let payload):
                    try self.push(id: outer.id, path: outer.path, body: ["ch": "rpc", "id": .string(outer.id), "dir": "res", "path": .string(outer.path), "payload": payload], keys: keys)
                case .segmented(let payload):
                    let full: JSONValue = ["ch": "rpc", "id": .string(outer.id), "dir": "res", "path": .string(outer.path), "payload": payload]
                    let raw = try RemoteJSON.encoder.encode(full)
                    let total = max(2, (raw.count + self.chunkBytes - 1) / self.chunkBytes)
                    for i in 0..<total {
                        if let delay = self.chunkDelay { try await Task.sleep(for: delay) }
                        let start = i * self.chunkBytes
                        let end = min(start + self.chunkBytes, raw.count)
                        let slice = raw.subdata(in: start..<end)
                        let segBody: JSONValue = ["ch": "rpc", "id": .string(outer.id), "dir": "res", "path": .string(outer.path),
                                                  "seg": ["i": .number(Double(i)), "n": .number(Double(total)), "data": .string(slice.base64EncodedString())]]
                        self.state.withLock { $0.chunkCount += 1 }
                        try self.push(id: outer.id, path: outer.path, body: segBody, keys: keys)
                    }
                case .rawFrames(let frames):
                    for frame in frames {
                        if let delay = self.chunkDelay { try await Task.sleep(for: delay) }
                        try self.push(id: outer.id, path: outer.path, body: frame, keys: keys)
                    }
                }
            } catch {}
        }
    }

    private func push(id: String, path: String, body: JSONValue, keys: RemoteSealedKeys) throws {
        let header = RemoteWireHeader(ch: "rpc", id: id, dir: "res", path: path, frame: "")
        let encodedBody = try RemoteJSON.encoder.encode(body)
        let aadBytes = try aad(header, role: "host")
        try state.withLock { state in
            guard !state.closed else { return }
            let out = state.sent
            state.sent += 1
            let sealed = try ChaChaPoly.seal(encodedBody, using: keys.hostToClient, nonce: try nonce(out), authenticating: aadBytes)
            let frame = RemoteWireHeader(ch: "rpc", id: id, dir: "res", path: path,
                                         frame: (Data(sealed.ciphertext) + Data(sealed.tag)).base64URL)
            state.inbox.append(try RemoteJSON.encoder.encode(frame))
        }
    }

    func receive() async throws -> Data {
        while true {
            let next: Data? = try state.withLock { state in
                if state.closed { throw URLError(.networkConnectionLost) }
                return state.inbox.isEmpty ? nil : state.inbox.removeFirst()
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func close() { state.withLock { $0.closed = true } }

    private func aad(_ header: RemoteWireHeader, role: String) throws -> Data {
        try remoteSealedAAD(hostID: mac.hostID, phoneID: phoneID.withLock { $0 }, accountID: mac.accountID, role: role,
                            ch: header.ch, id: header.id, dir: header.dir, path: header.path)
    }

    private func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
        var bytes = Data(repeating: 0, count: 4)
        var number = counter.bigEndian
        withUnsafeBytes(of: &number) { bytes.append(contentsOf: $0) }
        return try ChaChaPoly.Nonce(data: bytes)
    }
}

/// Whether `condition` holds within `timeout`, checked every few milliseconds: for effects that land on another task, so a
/// loaded test run waits as long as it needs instead of a fixed sleep that can lose the race.
private func eventually(within timeout: Duration = .seconds(5), _ condition: () async -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return await condition()
}

@Suite("Foreground resume socket racing")
struct ForegroundResumeSocketRacingTests {
    private static func makeChannel(holdUntil: Int = 1, route: RemoteProtection = .privateNetwork) async throws -> (RemoteSealedChannel, SealedMacWire) {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: holdUntil, answers: [
            "remoteControl.status": ["capabilities": ["protocolVersion": 1, "features": ["code-review-v1"]]]
        ])
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        let channel = RemoteSealedChannel(connection: connection, route: route)
        await channel.start()
        return (channel, wire)
    }

    @Test func healthyExistingSocketAnswersWithinItsHeadStartSoNothingIsDialed() async throws {
        let (existing, existingWire) = try await Self.makeChannel(holdUntil: 1, route: .privateNetwork)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(existing, host: "mac-1")

        let freshDialed = Mutex(false)
        // The head start covers the whole probe, so only the answer arriving in time decides it, not the machine's speed.
        let outcome = await client.recoverChannelInternal(host: "mac-1", networkChanged: false, probeTimeout: .seconds(2), probeHeadStart: .seconds(2)) {
            freshDialed.withLock { $0 = true }
            let (fresh, _) = try await Self.makeChannel(holdUntil: 1, route: .sealedRelay)
            return fresh
        }

        #expect(outcome == .existing(.privateNetwork))
        try await Task.sleep(for: .milliseconds(200))
        #expect(!freshDialed.withLock { $0 })
        #expect(await existing.isOpen)
        #expect(!existingWire.isClosed)
        #expect(existingWire.calls.contains("remoteControl.status"))
        // Features from the winning status probe are cached on the surviving channel.
        #expect(await existing.features == [.codeReview])
        await existing.close()
    }

    @Test func deadExistingSocketLosesToFreshDialAndClosesZombieSubstreamsImmediately() async throws {
        // holdUntil: 99 stalls the probe indefinitely, simulating a half-open dead TCP socket after sleep/handoff.
        let (dead, deadWire) = try await Self.makeChannel(holdUntil: 99, route: .privateNetwork)
        let stream = try await dead.openStream(path: "/ws/event-bus?pattern=session:created")
        #expect(try await stream.receive() == #"{"op":"ready"}"#)

        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(dead, host: "mac-1")

        let (fresh, freshWire) = try await Self.makeChannel(holdUntil: 1, route: .sealedRelay)
        let outcome = await client.recoverChannelInternal(host: "mac-1", networkChanged: true, probeTimeout: .seconds(5)) {
            try await Task.sleep(for: .milliseconds(25))
            return fresh
        }

        #expect(outcome == .fresh(.sealedRelay))
        #expect(await eventually { await dead.isOpen == false && deadWire.isClosed })
        // Substream on the dead socket immediately wakes with an error instead of stalling 45s.
        await #expect(throws: (any Error).self) { _ = try await stream.receive() }
        // Fresh winning channel is now installed and serves calls cleanly.
        let installed = try #require(try await client.rpcChannel(host: "mac-1"))
        #expect(installed === fresh)
        let reply = try await installed.call("sessions.list", input: ["ok": true])
        #expect(reply["ok"]?.bool == true)
        #expect(!freshWire.isClosed)
        await fresh.close()
    }

    @Test func backgroundSuspendedActiveChannelRevivesWhenProbeWinsOnForegroundResume() async throws {
        let (channel, wire) = try await Self.makeChannel(holdUntil: 1, route: .privateNetwork)
        // Hold an active stream so suspend() pauses the channel instead of closing it as idle.
        let stream = try await channel.openStream(path: "/agents/chat/s1")
        #expect(try await stream.receive() == #"{"op":"ready"}"#)

        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(channel, host: "mac-1")
        await client.suspend()
        #expect(await eventually {
            let accepts = await channel.accepts
            let isOpen = await channel.isOpen
            return !accepts && isOpen
        })

        let outcome = await client.recoverChannelInternal(host: "mac-1", networkChanged: false, probeTimeout: .seconds(2)) {
            try await Task.sleep(for: .seconds(5))
            return nil
        }

        #expect(outcome == .existing(.privateNetwork))
        #expect(await channel.accepts)
        #expect(!wire.isClosed)
        let reply = try await channel.call("sessions.list", input: ["revived": true])
        #expect(reply["revived"]?.bool == true)
        stream.close()
        await channel.close()
    }

    @Test func lateFreshChannelAfterExistingWinsIsClosedImmediately() async throws {
        let (existing, _) = try await Self.makeChannel(holdUntil: 1, route: .privateNetwork)
        let (fresh, freshWire) = try await Self.makeChannel(holdUntil: 1, route: .sealedRelay)

        // Fresh ignores cancellation and returns slightly after existing wins — racer must close it immediately.
        let winner = try await RemoteControl.raceExistingAndFresh(
            existing: existing,
            probe: { ["capabilities": ["protocolVersion": 1, "features": []]] },
            headStart: .zero,
            fresh: {
                try? await Task.sleep(for: .milliseconds(30))
                return fresh
            }
        )
        guard case .existing(let chosen, _) = try #require(winner) else {
            Issue.record("expected existing channel to win")
            return
        }
        #expect(chosen === existing)
        #expect(await eventually { await fresh.isOpen == false && freshWire.isClosed })
        await existing.close()
    }

    @Test func networkPathChangeResetsDirectRouteBackoffAndMonitorFiltersNoOpTransitions() async throws {
        let (existing, _) = try await Self.makeChannel(holdUntil: 1, route: .sealedRelay)
        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(existing, host: "mac-1")
        await client.seedFailedDirectRoute(host: "mac-1", preferred: "192.168.1.42")
        #expect(await client.directRouteMayAttempt(host: "mac-1") == false)

        _ = await client.recoverChannelInternal(host: "mac-1", networkChanged: true, probeTimeout: .seconds(2)) {
            try await Task.sleep(for: .seconds(5))
            return nil
        }
        #expect(await client.directRouteMayAttempt(host: "mac-1") == true)
        await existing.close()

        let wifi = RemoteNetworkPathMonitor.Fingerprint(satisfied: true, usesWiFi: true, usesCellular: false, usesWired: false, usesOther: false, isExpensive: false, isConstrained: false)
        let cellular = RemoteNetworkPathMonitor.Fingerprint(satisfied: true, usesWiFi: false, usesCellular: true, usesWired: false, usesOther: false, isExpensive: true, isConstrained: false)
        let offline = RemoteNetworkPathMonitor.Fingerprint(satisfied: false, usesWiFi: false, usesCellular: false, usesWired: false, usesOther: false, isExpensive: false, isConstrained: false)

        #expect(RemoteNetworkPathMonitor.shouldRecover(from: nil, to: wifi) == false)
        #expect(RemoteNetworkPathMonitor.shouldRecover(from: wifi, to: wifi) == false)
        #expect(RemoteNetworkPathMonitor.shouldRecover(from: wifi, to: offline) == false)
        #expect(RemoteNetworkPathMonitor.shouldRecover(from: wifi, to: cellular) == true)
        #expect(RemoteNetworkPathMonitor.shouldRecover(from: offline, to: wifi) == true)
    }

    @Test func concurrentRpcChannelAwaitsInFlightRecoveryWithSingleFreshDialAndZeroLeaks() async throws {
        // Hold a stream so suspend() pauses the dead channel instead of dropping it immediately.
        let (dead, deadWire) = try await Self.makeChannel(holdUntil: 99, route: .privateNetwork)
        let stream = try await dead.openStream(path: "/agents/chat/s1")
        #expect(try await stream.receive() == #"{"op":"ready"}"#)

        let client = RemoteControl(store: MemoryRemoteCredentialStore())
        await client.installTestChannel(dead, host: "mac-1")
        await client.suspend()
        #expect(await eventually {
            let accepts = await dead.accepts
            let isOpen = await dead.isOpen
            return !accepts && isOpen
        })

        let freshDials = Mutex(0)
        let (fresh, freshWire) = try await Self.makeChannel(holdUntil: 1, route: .sealedRelay)

        // Start foreground recovery and a concurrent `rpcChannel(host:)` call (like `keepFresh()` on `.active`).
        async let recovered = client.recoverChannelInternal(host: "mac-1", networkChanged: false, probeTimeout: .seconds(5)) {
            freshDials.withLock { $0 += 1 }
            try await Task.sleep(for: .milliseconds(40))
            return fresh
        }
        // Yield briefly so recovery registers its in-flight task, then issue concurrent rpcChannel lookups.
        try await Task.sleep(for: .milliseconds(5))
        async let rpcA = client.rpcChannel(host: "mac-1")
        async let rpcB = client.rpcChannel(host: "mac-1")

        let outcome = await recovered
        let chA = try await rpcA
        let chB = try await rpcB

        #expect(outcome == .fresh(.sealedRelay))
        #expect(freshDials.withLock { $0 } == 1)
        #expect(chA === fresh)
        #expect(chB === fresh)
        #expect(await eventually { await dead.isOpen == false && deadWire.isClosed })
        #expect(!freshWire.isClosed)
        stream.close()
        await fresh.close()
    }
}

private extension RemoteControl {
    func seedFailedDirectRoute(host: String, preferred: String) {
        var state = RemoteDirectRouteState(preferred: preferred)
        state.failed(at: .now)
        directRouteState[host] = state
    }

    func directRouteMayAttempt(host: String) -> Bool {
        directRouteState[host]?.mayAttempt(at: .now) ?? true
    }
}
