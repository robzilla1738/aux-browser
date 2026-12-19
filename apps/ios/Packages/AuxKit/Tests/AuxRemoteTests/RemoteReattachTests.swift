import CryptoKit
import Foundation
import Network
import Security
import Synchronization
import Testing
@testable import AuxRemote

/// Match the daemon’s reattach vectors across a change of transport. See apps/daemon/src/remote/reattach.ts.
@Suite("Reattaching a sealed session", .serialized)
struct RemoteReattachTests {
    struct Vectors: Decodable {
        struct Route: Decodable { let hostId: String; let deviceId: String; let accountId: UInt64 }
        struct Client: Decodable { let sid: String; let nonce: String; let sent: UInt64; let received: UInt64 }
        struct Host: Decodable { let nonce: String; let sent: UInt64; let received: UInt64 }
        let confirmHex, saltHex, sid, keyHex: String
        let route: Route
        let client: Client
        let host: Host
        let clientProof, hostProof: String
    }

    static func hex(_ text: String) -> Data {
        Data(stride(from: 0, to: text.count, by: 2).map { UInt8(text.dropFirst($0).prefix(2), radix: 16)! })
    }

    @Test func theDerivationAndProofsMatchTheMacsByteForByte() throws {
        let url = try #require(Bundle.module.url(forResource: "remote-reattach-vectors", withExtension: "json", subdirectory: "Fixtures"))
        let vectors = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
        let derived = RemoteReattach.derive(confirmation: SymmetricKey(data: Self.hex(vectors.confirmHex)), salt: Self.hex(vectors.saltHex))
        #expect(derived.sid == vectors.sid)
        #expect(derived.key.withUnsafeBytes { Data($0) } == Self.hex(vectors.keyHex))
        let claim = RemoteReattach.Claim(sid: vectors.client.sid, nonce: vectors.client.nonce, sent: vectors.client.sent, received: vectors.client.received)
        let answer = RemoteReattach.Answer(nonce: vectors.host.nonce, sent: vectors.host.sent, received: vectors.host.received)
        let route = vectors.route
        #expect(RemoteReattach.proof(derived.key, client: true, hostID: route.hostId, deviceID: route.deviceId, accountID: route.accountId,
                                     claim: claim).base64URL == vectors.clientProof)
        #expect(RemoteReattach.proof(derived.key, client: false, hostID: route.hostId, deviceID: route.deviceId, accountID: route.accountId,
                                     claim: claim, answer: answer).base64URL == vectors.hostProof)
    }

    @Test func aSessionContinuesOnANewTransportInOneRoundTripWithItsCountersMovingOn() async throws {
        let mac = ReattachMac()
        let first = mac.wire()
        let connection = try await RemoteSealedConnection.reattach(wire: first, ticket: mac.ticket())
        #expect(connection.version == 3 && connection.hybrid)
        #expect(mac.reattaches == 1)
        #expect(try await Self.echo(connection, "sessions.list")["path"]?.string == "sessions.list")

        // The hello spent the phone's counter 5 and the welcome the Mac's 5; one call each way since.
        let ticket = try #require(await connection.retire())
        #expect((ticket.sent, ticket.received) == (7, 7))
        #expect(first.isClosed)
        await #expect(throws: RemoteSealError.unavailable) {
            try await connection.send(ch: "rpc", id: "x", dir: "req", path: "sessions.list", payload: [:])
        }
        #expect(await connection.retire() == nil)

        let second = mac.wire()
        let continued = try await RemoteSealedConnection.reattach(wire: second, ticket: ticket)
        #expect(try await Self.echo(continued, "sessions.get")["path"]?.string == "sessions.get")
        #expect(mac.reattaches == 2)
        await continued.close()
    }

    @Test func framesLostWithTheOldTransportAreSkippedNotSealedAgain() async throws {
        let mac = ReattachMac()
        // The phone sealed two frames the Mac never got: its next counter is 7 while the Mac expects 5.
        let connection = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket(sent: 7, received: 5))
        #expect(try await Self.echo(connection, "sessions.list")["path"]?.string == "sessions.list")
        await connection.close()
    }

    @Test(arguments: [ReattachMac.Forgery.proof, .received, .sent, .hostID, .extraField])
    func aWelcomeThatDoesNotProveItselfOrFollowTheCountersIsRefused(_ forgery: ReattachMac.Forgery) async throws {
        let mac = ReattachMac(forgery: forgery)
        await #expect(throws: RemoteSealError.authentication) {
            _ = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket())
        }
    }

    @Test func aReplayedHelloAndASpentTicketAreRefused() async throws {
        let mac = ReattachMac()
        let ticket = mac.ticket()
        let connection = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: ticket)
        _ = try await Self.echo(connection, "sessions.list")
        // The same hello again names counters the Mac has spent.
        let replay = mac.wire()
        try await replay.send(try #require(mac.hellos.first))
        await #expect(throws: (any Error).self) { _ = try await replay.receive() }
        // So does the ticket it came from.
        await #expect(throws: (any Error).self) { _ = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: ticket) }
        #expect(mac.reattaches == 1)
        // The live session is untouched by both.
        #expect(try await Self.echo(connection, "sessions.get")["path"]?.string == "sessions.get")
        await connection.close()
    }

    @Test func aTicketForASessionTheMacNoLongerKeepsFailsSoAFullHandshakeFollows() async throws {
        let mac = ReattachMac(parked: false)
        await #expect(throws: (any Error).self) { _ = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket()) }
    }

    @Test func anExpiredTicketSendsNothing() async throws {
        let mac = ReattachMac(), wire = mac.wire()
        let old = mac.ticket(parkedAt: .now - RemoteReattach.window - .seconds(1))
        await #expect(throws: RemoteSealError.authentication) { _ = try await RemoteSealedConnection.reattach(wire: wire, ticket: old) }
        #expect(mac.hellos.isEmpty)
    }

    @Test func aVersion2SessionLeavesNoTicketAndSealsNothingOnceRetired() async throws {
        let mac = FakeMac()
        let wire = SealedMacWire(mac: mac, holdUntil: 1)
        let connection = try await RemoteSealedConnection.open(wire: wire, host: mac.asPaired, identity: RelayPairingTests.phone(),
                                                               secret: mac.secret, custody: .memory(), name: "Test")
        #expect(connection.version == 2)
        #expect(await connection.retire() == nil)
        #expect(wire.isClosed)
        await #expect(throws: RemoteSealError.unavailable) {
            try await connection.send(ch: "rpc", id: "x", dir: "req", path: "sessions.list", payload: [:])
        }
    }

    @Test func aChannelLeavesItsSessionWhenItsTransportEndsButNotWhenRefused() async throws {
        #expect(RemoteSealedChannel.parks(after: RemoteSealError.unavailable))
        #expect(RemoteSealedChannel.parks(after: URLError(.networkConnectionLost)))
        #expect(!RemoteSealedChannel.parks(after: RemoteSealError.revoked))
        #expect(!RemoteSealedChannel.parks(after: RemoteSealError.authentication))
        #expect(!RemoteSealedChannel.parks(after: RemoteSealError.malformed))
        #expect(!RemoteSealedChannel.parks(after: RemoteError.signedOut))

        let mac = ReattachMac()
        let parked = Mutex<RemoteReattachTicket?>(nil)
        let channel = RemoteSealedChannel(connection: try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket()),
                                          idleTimeout: .milliseconds(40)) { ticket in parked.withLock { $0 = ticket } }
        await channel.start()
        #expect(try await channel.call("sessions.list", input: [:])["path"]?.string == "sessions.list")
        // Idle, it closes itself and leaves its session behind.
        #expect(await eventually { parked.withLock { $0 } != nil })
        let ticket = try #require(parked.withLock { $0 })
        #expect((ticket.sent, ticket.received) == (7, 7))
    }

    @Test func handingOverEndsTheChannelsCallsAsADroppedSocketWouldAndGivesItsSession() async throws {
        let mac = ReattachMac(holdAnswers: true)
        let parked = Mutex(0)
        let channel = RemoteSealedChannel(connection: try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket())) { _ in
            parked.withLock { $0 += 1 }
        }
        await channel.start()
        let waiting = Task { try await channel.call("sessions.list", input: [:]) }
        #expect(await eventually { mac.calls.count == 1 })
        let ticket = try #require(await channel.handOver())
        await #expect(throws: RemoteError.self) { _ = try await waiting.value }
        #expect(await !channel.isOpen)
        #expect(await channel.handOver() == nil)
        // Handed over, not parked: the reattach that took it is the only one that can use it.
        try await Task.sleep(for: .milliseconds(30))
        #expect(parked.withLock { $0 } == 0)
        let continued = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: ticket)
        await continued.close()
    }

    @Test func thePhoneKeepsOnlyTheNewestSessionsTicketAndOnlyForAMacThatTakesIt() async throws {
        let harness = try LoopbackHarness()
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID
        let mac = harness.reattachMac
        let connection = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket(host: harness.paired))
        await client.noteNewest(connection, host: host)

        let channel = await client.channel(on: connection, host: host)
        await channel.start()
        await channel.close()
        #expect(await eventually { await client.reattachTickets[host] != nil })
        // A Mac that hasn't listed the feature isn't asked.
        #expect(await client.reattachSource(host: host).take() == nil)
        await client.noteFeatures([.sealedReattach], host: host)
        let source = await client.reattachSource(host: host)
        let taken = try #require(await source.take())
        #expect(taken.reattach.sid == mac.key.sid)
        // One ticket, one reattach: the source gives it once, and it left the store.
        #expect(await source.take() == nil)
        #expect(await client.reattachTickets[host] == nil)

        // A session made after this one is the Mac's newest, so this one's ticket is not kept.
        let older = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: taken)
        let olderChannel = await client.channel(on: older, host: host)
        await client.setNewest("another-session", host: host)
        await olderChannel.close()
        try await Task.sleep(for: .milliseconds(30))
        #expect(await client.reattachTickets[host] == nil)
    }

    @Test func aChannelEndingAfterItsMacsChannelsCloseLeavesNoTicket() async throws {
        let harness = try LoopbackHarness()
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID, mac = harness.reattachMac
        let connection = try await RemoteSealedConnection.reattach(wire: mac.wire(), ticket: mac.ticket(host: harness.paired))
        await client.noteNewest(connection, host: host)
        let channel = await client.channel(on: connection, host: host)
        await client.closeChannels(host: host)
        await client.noteNewest(connection, host: host)
        await channel.close()
        try await Task.sleep(for: .milliseconds(30))
        #expect(await client.reattachTickets[host] == nil)
    }

    @Test func aNewChannelContinuesTheParkedSessionOverTheMacsNetworkWithNoHandshake() async throws {
        let harness = try LoopbackHarness()
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID
        await client.park(harness.reattachMac.ticket(host: harness.paired), host: harness.hostID, features: [.sealedReattach])

        let channel = try #require(try await client.rpcChannel(host: host))
        #expect(try await channel.call("sessions.list", input: [:])["path"]?.string == "sessions.list")
        #expect(harness.reattachMac.reattaches == 1)
        #expect(harness.mac.hellos == 0)
        #expect(harness.accepted == 1)
        #expect(await client.reattachTickets[host] == nil)
        await channel.close()
    }

    @Test func aRefusedReattachFallsBackToAFullHandshakeOnAFreshTransport() async throws {
        let harness = try LoopbackHarness(parked: false)
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID
        await client.park(harness.reattachMac.ticket(host: harness.paired), host: host, features: [.sealedReattach])

        let channel = try #require(try await client.rpcChannel(host: host))
        #expect(try await channel.call("sessions.list", input: [:])["path"]?.string == "sessions.list")
        #expect(harness.reattachMac.reattaches == 0)
        #expect(harness.mac.hellos == 1)
        #expect(harness.accepted == 2)
        await channel.close()
    }

    @Test func withoutTheMacsFeatureTheTicketIsNeverTried() async throws {
        let harness = try LoopbackHarness()
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID
        await client.park(harness.reattachMac.ticket(host: harness.paired), host: host, features: [])

        let channel = try #require(try await client.rpcChannel(host: host))
        _ = try await channel.call("sessions.list", input: [:])
        #expect(harness.reattachMac.hellos.isEmpty)
        #expect(harness.mac.hellos == 1)
        #expect(harness.accepted == 1)
        await channel.close()
    }

    @Test func prewarmOpensTheChannelAndACallMadeMeanwhileWaitsForIt() async throws {
        let harness = try LoopbackHarness()
        defer { harness.stop() }
        let client = harness.client, host = harness.hostID
        await client.prewarm(host: host)
        async let a = client.rpcChannel(host: host)
        async let b = client.rpcChannel(host: host)
        let (first, second) = try await (a, b)
        #expect(first != nil && first === second)
        #expect(harness.accepted == 1)
        #expect(harness.mac.hellos == 1)
        await first?.close()
    }

    static func echo(_ connection: RemoteSealedConnection, _ path: String) async throws -> JSONValue {
        let id = UUID().uuidString.lowercased()
        try await connection.send(ch: "rpc", id: id, dir: "req", path: path,
                                  payload: ["ch": "rpc", "id": .string(id), "dir": "req", "path": .string(path), "payload": [:]])
        let frame = try await connection.receive()
        #expect(frame.id == id)
        return frame.payload["payload"] ?? .null
    }
}

/// A Mac holding one parked version 3 session for one phone, as the daemon's reattach.ts keeps it: its traffic keys, its
/// counters, and the reattach key from the session's confirmation key. Each `wire()` is one transport to it; the newest
/// one that reattaches takes the session from the one before, which it closes.
final class ReattachMac: @unchecked Sendable {
    enum Forgery: Sendable { case proof, received, sent, hostID, extraField }
    struct State {
        var sent: UInt64 = 5, received: UInt64 = 5
        var parked: Bool
        var reattaches = 0
        var hellos: [Data] = []
        var calls: [String] = []
        var live: ReattachMacWire?
    }
    let hostID: String, accountID: Int, deviceID: String
    let key: RemoteReattach.Key
    let toMac = SymmetricKey(size: .bits256), toPhone = SymmetricKey(size: .bits256)
    let forgery: Forgery?
    let holdAnswers: Bool
    let state: Mutex<State>

    init(hostID: String = UUID().uuidString.lowercased(), accountID: Int = 3, deviceID: String = UUID().uuidString.lowercased(),
         parked: Bool = true, forgery: Forgery? = nil, holdAnswers: Bool = false) {
        (self.hostID, self.accountID, self.deviceID, self.forgery, self.holdAnswers) = (hostID, accountID, deviceID, forgery, holdAnswers)
        key = RemoteReattach.derive(confirmation: SymmetricKey(size: .bits256), salt: Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        state = Mutex(State(parked: parked))
    }

    var reattaches: Int { state.withLock { $0.reattaches } }
    var hellos: [Data] { state.withLock { $0.hellos } }
    var calls: [String] { state.withLock { $0.calls } }

    func wire() -> ReattachMacWire { ReattachMacWire(mac: self) }

    func ticket(host: RemotePairedHost? = nil, sent: UInt64 = 5, received: UInt64 = 5, parkedAt: ContinuousClock.Instant = .now) -> RemoteReattachTicket {
        let host = host ?? RemotePairedHost(hostID: hostID, hostName: "Studio", relayHostID: UUID().uuidString.lowercased(), accountID: accountID,
                                            publicKey: P256.KeyAgreement.PrivateKey().publicKey.x963Representation, addresses: [], port: 21530)
        return RemoteReattachTicket(reattach: key, sendKey: toMac, receiveKey: toPhone, sent: sent, received: received, host: host,
                                    phoneID: deviceID, parkedAt: parkedAt)
    }

    func aad(_ header: RemoteWireHeader, role: String) throws -> Data {
        try remoteSealedAAD(version: 3, hostID: hostID, phoneID: deviceID, accountID: accountID, role: role,
                            ch: header.ch, id: header.id, dir: header.dir, path: header.path)
    }

    static func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
        try ChaChaPoly.Nonce(data: Data(count: 4) + withUnsafeBytes(of: counter.bigEndian) { Data($0) })
    }
}

final class ReattachMacWire: RemoteWire, @unchecked Sendable {
    private struct State { var inbox: [Data] = []; var attached = false; var closed = false }
    private let mac: ReattachMac
    private let state = Mutex(State())
    init(mac: ReattachMac) { self.mac = mac }

    var isClosed: Bool { state.withLock { $0.closed } }

    func send(_ data: Data) async throws {
        guard !isClosed else { throw URLError(.networkConnectionLost) }
        if state.withLock({ $0.attached }) { return try answer(data) }
        mac.state.withLock { $0.hellos.append(data) }
        guard let welcome = welcome(data) else { return close() }
        state.withLock { $0.attached = true; $0.inbox.append(welcome) }
    }

    /// The Mac's side of a reattach hello: the welcome, or nil for a refusal (the Mac ends the transport).
    private func welcome(_ data: Data) -> Data? {
        guard let hello = RemoteFlatJSON.decode(data),
              Set(hello.keys) == ["type", "v", "mode", "accountId", "deviceId", "sid", "nonce", "sent", "received", "proof"],
              hello.string("type") == "hello", hello["v"] == .int(3), hello.string("mode") == "reattach",
              hello["accountId"] == .int(UInt64(mac.accountID)), hello.string("deviceId") == mac.deviceID, hello.string("sid") == mac.key.sid,
              let nonce = hello.string("nonce"), hello.bytes("nonce", count: 16) != nil,
              case .int(let sent)? = hello["sent"], case .int(let received)? = hello["received"], let proof = hello.bytes("proof", count: 32)
        else { return nil }
        let claim = RemoteReattach.Claim(sid: mac.key.sid, nonce: nonce, sent: sent, received: received)
        let account = UInt64(mac.accountID)
        guard HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: RemoteReattach.transcript(client: true, hostID: mac.hostID,
                  deviceID: mac.deviceID, accountID: account, claim: claim), using: mac.key.key) else { return nil }
        let taken = mac.state.withLock { state -> (answer: RemoteReattach.Answer, previous: ReattachMacWire?)? in
            guard state.parked, sent >= state.received, received <= state.sent else { return nil }
            let answer = RemoteReattach.Answer(nonce: Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64URL, sent: state.sent, received: sent + 1)
            defer { state.live = self; state.sent += 1; state.received = sent + 1; state.reattaches += 1 }
            return (answer, state.live)
        }
        guard let taken else { return nil }
        taken.previous?.close()
        // A forged welcome is signed over what it says, so only the check it breaks can catch it.
        var answer = taken.answer, hostID = mac.hostID
        switch mac.forgery {
        case .received?: answer = RemoteReattach.Answer(nonce: answer.nonce, sent: answer.sent, received: answer.received + 1)
        case .sent?: answer = RemoteReattach.Answer(nonce: answer.nonce, sent: received - 1, received: answer.received)
        case .hostID?: hostID = UUID().uuidString.lowercased()
        default: break
        }
        var hostProof = RemoteReattach.proof(mac.key.key, client: false, hostID: hostID, deviceID: mac.deviceID, accountID: account,
                                             claim: claim, answer: answer)
        if mac.forgery == .proof { hostProof[0] ^= 1 }
        var fields: [(String, RemoteFlatJSON.Value)] = [("type", .string("welcome")), ("v", .int(3)), ("mode", .string("reattach")),
            ("hostId", .string(hostID)), ("nonce", .string(answer.nonce)), ("sent", .int(answer.sent)), ("received", .int(answer.received))]
        if mac.forgery == .extraField { fields.append(("scope", .string("local"))) }
        return RemoteFlatJSON.encode(fields + [("proof", .string(hostProof.base64URL))])
    }

    /// A sealed call on the continued session, answered with its own path.
    private func answer(_ data: Data) throws {
        let outer = try JSONDecoder().decode(RemoteWireHeader.self, from: data)
        let bytes = try #require(Data(base64URL: outer.frame))
        let counter = mac.state.withLock { state in defer { state.received += 1 }; return state.received }
        let box = try ChaChaPoly.SealedBox(nonce: ReattachMac.nonce(counter), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        _ = try ChaChaPoly.open(box, using: mac.toMac, authenticating: mac.aad(outer, role: "client"))
        mac.state.withLock { $0.calls.append(outer.path) }
        guard !mac.holdAnswers else { return }
        let header = RemoteWireHeader(ch: "rpc", id: outer.id, dir: "res", path: outer.path, frame: "")
        let body = try JSONEncoder().encode(JSONValue.object(["ch": "rpc", "id": .string(outer.id), "dir": "res", "path": .string(outer.path),
                                                               "payload": ["path": .string(outer.path)]]))
        let out = mac.state.withLock { state in defer { state.sent += 1 }; return state.sent }
        let sealed = try ChaChaPoly.seal(body, using: mac.toPhone, nonce: ReattachMac.nonce(out), authenticating: mac.aad(header, role: "host"))
        let frame = RemoteWireHeader(ch: "rpc", id: outer.id, dir: "res", path: outer.path, frame: (Data(sealed.ciphertext) + Data(sealed.tag)).base64URL)
        let encoded = try JSONEncoder().encode(frame)
        state.withLock { $0.inbox.append(encoded) }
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
}

/// A paired-with-this-phone-only Mac on loopback TCP: each connection is a reattach (`ReattachMac`) when its first frame
/// asks for one, else a full version 2 handshake and calls (`FakeMac` through `SealedMacWire`).
final class LoopbackHarness: @unchecked Sendable {
    let mac = FakeMac()
    let reattachMac: ReattachMac
    let store = RemotePairStore(service: "org.example.aux.ReattachTest.\(UUID().uuidString)")
    let client: RemoteControl
    let paired: RemotePairedHost
    var hostID: String { paired.relayHostID }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "org.example.aux.reattach-loopback")
    private final class Count: Sendable { let value = Mutex(0) }
    private let count = Count()
    var accepted: Int { count.value.withLock { $0 } }

    init(parked: Bool = true) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        // The phone's own identity, as its first pairing would have saved it, approved on the Mac.
        let phone = RelayPairingTests.phone()
        try store.write(JSONSerialization.data(withJSONObject: ["id": phone.id, "privateKey": phone.key.rawRepresentation.base64EncodedString()]),
                        account: "phone-identity-v2")
        mac.approve(phone)
        reattachMac = ReattachMac(hostID: mac.hostID, accountID: mac.accountID, deviceID: phone.id, parked: parked)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [mac, reattachMac, queue, count] connection in
            count.value.withLock { $0 += 1 }
            connection.start(queue: queue)
            Task { await Self.serve(connection, mac: mac, reattachMac: reattachMac) }
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let port = listener.port?.rawValue else { throw URLError(.cannotConnectToHost) }
        paired = RemotePairedHost(hostID: mac.hostID, hostName: "Studio", relayHostID: RemoteControl.localHostID(mac.hostID), accountID: mac.accountID,
                                  publicKey: mac.key.publicKey.x963Representation, addresses: ["127.0.0.1"], port: port, scope: "local")
        try store.save(paired)
        client = FakeServer.make(pairStore: store) { _ in .init(body: [:]) }.client
    }

    func stop() {
        listener.cancel()
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: store.service] as CFDictionary)
    }

    private static func serve(_ connection: NWConnection, mac: FakeMac, reattachMac: ReattachMac) async {
        var buffer = Data(), backend: (any RemoteWire)?
        defer { connection.cancel(); backend?.close() }
        while true {
            guard let chunk = await read(connection) else { return }
            buffer.append(chunk)
            while buffer.count >= 4 {
                let length = buffer.prefix(4).reduce(0) { ($0 << 8) | Int($1) }
                guard buffer.count >= 4 + length else { break }
                let frame = buffer.subdata(in: 4..<(4 + length))
                buffer.removeSubrange(0..<(4 + length))
                if backend == nil {
                    let wire: any RemoteWire = String(decoding: frame, as: UTF8.self).contains(#""mode":"reattach""#)
                        ? reattachMac.wire() : SealedMacWire(mac: mac, holdUntil: 1)
                    backend = wire
                    Task {
                        while let out = try? await wire.receive() {
                            var framed = withUnsafeBytes(of: UInt32(out.count).bigEndian) { Data($0) }
                            framed.append(out)
                            connection.send(content: framed, completion: .idempotent)
                        }
                        connection.cancel()
                    }
                }
                do { try await backend?.send(frame) } catch { return }
            }
        }
    }

    private static func read(_ connection: NWConnection) async -> Data? {
        await withCheckedContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, done, error in
                continuation.resume(returning: error == nil && !(data?.isEmpty ?? true) ? data : (done || error != nil ? nil : Data()))
            }
        }
    }
}

extension RemoteControl {
    /// As a channel to `host` that ended would leave it, for a Mac whose status listed `features`.
    func park(_ ticket: RemoteReattachTicket, host: String, features: Set<RemoteFeature>) {
        newestSessions[host] = ticket.reattach.sid
        reattachTickets[host] = ticket
        noteFeatures(features, host: host)
    }
    func noteNewest(_ connection: RemoteSealedConnection, host: String) { newestSessions[host] = connection.reattachKey?.sid }
    func setNewest(_ sid: String, host: String) { newestSessions[host] = sid }
}

private func eventually(within timeout: Duration = .seconds(5), _ condition: () async -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return await condition()
}
