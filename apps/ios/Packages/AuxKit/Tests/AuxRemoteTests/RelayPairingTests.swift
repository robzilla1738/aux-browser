import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// Pairing and resuming through the relay's `/v2` channel, against a relay and a Mac that behave as
/// services/aux-cloud/src/relay-hub.ts and apps/daemon/src/remote/direct-peer.ts do.
@Suite("Pairing through the relay")
struct RelayPairingTests {
    typealias Identity = (id: String, key: P256.KeyAgreement.PrivateKey)
    static func phone() -> Identity { (UUID().uuidString.lowercased(), P256.KeyAgreement.PrivateKey()) }

    @Test func anInvitationWithoutAnAddressNamesTheRelayHost() throws {
        let mac = FakeMac()
        let parsed = try RemotePairingInvitation(url: mac.invitation(addresses: nil))
        #expect(parsed.addresses.isEmpty)
        #expect(parsed.relayHostID == mac.relayHostID)
        #expect(parsed.secret == mac.secret)
        #expect(try RemotePairingInvitation(url: mac.invitation(addresses: "192.168.1.4")).addresses == ["192.168.1.4"])
        // Nothing to dial and no relay host to ask for, or an address list that names nothing.
        #expect(throws: RemoteSealError.invalidInvitation) { try RemotePairingInvitation(url: mac.invitation(addresses: nil, relayHost: false)) }
        #expect(throws: RemoteSealError.invalidInvitation) { try RemotePairingInvitation(url: mac.invitation(addresses: "")) }
    }

    @Test func theRelayChannelIsTheMacsV2Path() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: [:]) }
        let request = try await fake.client.socketRequest(path: "remote/hosts/cloud-1/v2", timeout: 160)
        #expect(request.url?.scheme == "wss")
        #expect(request.url?.path() == "/remote/hosts/cloud-1/v2")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer access-1")
        #expect(request.timeoutInterval == 160)
    }

    @Test func aWorkingRelayDoesNotWaitForStalePrivateAddresses() async throws {
        let mac = FakeMac(), phone = Self.phone()
        try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone")
        let cancelled = Mutex(false)
        let connection = try await RemoteControl.raceSealedRoutes(direct: {
            do {
                try await Task.sleep(for: .seconds(3))
                return nil
            } catch {
                cancelled.withLock { $0 = true }
                throw error
            }
        }, relay: {
            try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { FakeRelay(mac: mac) }
        })
        #expect(connection?.protection == .sealedRelay)
        #expect(cancelled.withLock { $0 })
        await connection?.close()
    }

    @Test func chatAndEventSocketsCanUseTheSameDiscoveredLANEndpoint() async throws {
        let probe = RemoteDirectProbe()
        let chat = Task { try await probe.result() }
        let events = Task { try await probe.result() }
        await probe.finish(.success(.address("192.168.1.4")))
        #expect(try await chat.value == .address("192.168.1.4"))
        #expect(try await events.value == .address("192.168.1.4"))
    }

    @Test func aRelayWinnerCancelsOnlyItsWaitForLANDiscovery() async throws {
        let mac = FakeMac(), phone = Self.phone(), probe = RemoteDirectProbe()
        try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone")
        let otherSocket = Task { try await probe.result() }
        let connection = try await RemoteControl.raceSealedRoutes(direct: {
            _ = try await probe.result()
            return nil
        }, relay: {
            try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { FakeRelay(mac: mac) }
        })
        #expect(connection?.protection == .sealedRelay)
        await connection?.close()
        await probe.finish(.success(.address("192.168.1.4")))
        #expect(try await otherSocket.value == .address("192.168.1.4"))
    }

    @Test func aPhoneWithTheInvitationPairsOnceThePersonAllowsIt() async throws {
        let mac = FakeMac(), relay = FakeRelay(mac: mac), phone = Self.phone()
        try await RemoteControl.pair(over: relay, with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "Taylor's iPhone")
        #expect(mac.asked == [phone.id])
        #expect(mac.approved[phone.id] == phone.key.publicKey.x963Representation)
        #expect(mac.names[phone.id] == "Taylor's iPhone")
        // What crossed the relay, in order: the pairing hello, then the proof. Nothing else, and the channel is closed.
        #expect(relay.fromPhone.map { $0["type"]?.string } == ["hello", "auth"])
        #expect(relay.fromPhone.first?["mode"]?.string == "pair")
        #expect(relay.fromPhone.first?["accountId"]?.int == mac.accountID)
        #expect(Set(relay.fromPhone.first?.object?.keys.map { $0 } ?? []) == ["type", "v", "mode", "accountId", "deviceId", "phoneName", "phonePub", "ephPub", "nonce", "kemPub"])
        #expect(relay.isClosed)

        // The pairing it made resumes on a fresh channel.
        let connection = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { FakeRelay(mac: mac) }
        await connection.close()
    }

    @Test func aWrongSecretAsksNobodyAndSaysThePairingEnded() async throws {
        let mac = FakeMac(), relay = FakeRelay(mac: mac)
        await #expect(throws: RemotePairingError.ended) {
            try await RemoteControl.pair(over: relay, with: mac.asPaired, identity: Self.phone(), secret: Data(repeating: 9, count: 32), custody: .memory(), name: "iPhone")
        }
        #expect(mac.asked.isEmpty)
        #expect(mac.approved.isEmpty)
        #expect(relay.isClosed)
    }

    @Test func aDeclinedRequestAndAClosedInvitationEndThePairing() async throws {
        let declining = FakeMac(answer: .decline)
        await #expect(throws: RemotePairingError.ended) {
            try await RemoteControl.pair(over: FakeRelay(mac: declining), with: declining.asPaired, identity: Self.phone(), secret: declining.secret, custody: .memory(), name: "iPhone")
        }
        #expect(declining.asked.count == 1)
        #expect(declining.approved.isEmpty)
        // No code showing on the Mac: it ends the channel at the hello and asks nobody.
        let shut = FakeMac(invitationOpen: false), relay = FakeRelay(mac: shut)
        await #expect(throws: RemotePairingError.ended) {
            try await RemoteControl.pair(over: relay, with: shut.asPaired, identity: Self.phone(), secret: shut.secret, custody: .memory(), name: "iPhone")
        }
        #expect(shut.asked.isEmpty)
        #expect(relay.fromPhone.count == 1)
    }

    @Test func nobodyAnsweringOnTheMacTimesOut() async throws {
        // The relay's own deadline for a pairing.
        let unanswered = FakeMac(answer: .never), relay = FakeRelay(mac: unanswered, pairingDeadline: .milliseconds(50))
        await #expect(throws: RemotePairingError.timedOut) {
            try await RemoteControl.pair(over: relay, with: unanswered.asPaired, identity: Self.phone(), secret: unanswered.secret, custody: .memory(), name: "iPhone")
        }
        #expect(unanswered.asked.count == 1)
        #expect(unanswered.approved.isEmpty)
        // And the phone's, should the relay never say.
        let silent = FakeMac(answer: .never), quiet = FakeRelay(mac: silent)
        await #expect(throws: RemotePairingError.timedOut) {
            try await RemoteControl.pair(over: quiet, with: silent.asPaired, identity: Self.phone(), secret: silent.secret, custody: .memory(), name: "iPhone", timeout: 0.2)
        }
        #expect(quiet.isClosed)
    }

    @Test func aRelayThatIsNotTakingAnotherPairingSaysSo() async throws {
        let mac = FakeMac(), relay = FakeRelay(mac: mac, limited: true)
        await #expect(throws: RemotePairingError.limited) {
            try await RemoteControl.pair(over: relay, with: mac.asPaired, identity: Self.phone(), secret: mac.secret, custody: .memory(), name: "iPhone")
        }
        // The relay refused the hello itself: the Mac heard nothing.
        #expect(mac.hellos == 0)
        #expect(mac.asked.isEmpty)
    }

    @Test func aMacThatIsNotThereIsUnreachableAndAnImpostorFailsItsProof() async throws {
        let mac = FakeMac()
        await #expect(throws: RemotePairingError.unreachable) {
            try await RemoteControl.pair(over: DeadWire(), with: mac.asPaired, identity: Self.phone(), secret: mac.secret, custody: .memory(), name: "iPhone")
        }
        // Something that answers for the Mac without its key: the phone's proof fails there, or its welcome fails here.
        let impostor = FakeMac(hostID: mac.hostID, secret: mac.secret, forgesWelcome: true)
        await #expect(throws: RemoteSealError.authentication) {
            try await RemoteControl.pair(over: FakeRelay(mac: impostor), with: mac.asPaired, identity: Self.phone(), secret: mac.secret, custody: .memory(), name: "iPhone")
        }
    }

    @Test func aMacThatDropsMidHandshakeIsNotAnUnpairedPhone() async throws {
        let mac = FakeMac(), phone = Self.phone()
        try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone")

        // The Mac's link drops under the first channel (the relay's 1012), and it is back for the next.
        let opened = Counter()
        let connection = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) {
            FakeRelay(mac: mac, hostGone: opened.next("channel") == 1)
        }
        await connection.close()
        #expect(opened.next("channel") == 3)

        // It drops and stays away: the relay refuses the next channel, which is a Mac offline and nothing about the pairing.
        let away = Counter()
        do {
            _ = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) {
                guard away.next("channel") == 1 else { throw URLError(.badServerResponse) }
                return FakeRelay(mac: mac, hostGone: true)
            }
            Issue.record("expected the second channel to fail")
        } catch {
            #expect(!RemoteControl.needsPairing(error))
        }

        // Removed on the Mac: it is there for both channels and ends both.
        mac.revoke(phone.id)
        let refused = Counter()
        await #expect(throws: RemoteSealError.unconfirmedPairing) {
            _ = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { _ = refused.next("channel"); return FakeRelay(mac: mac) }
        }
        #expect(refused.next("channel") == 3)
    }

    @Test func explicitRelayRejectionOutranksALaterDirectFailure() async {
        await #expect(throws: RemoteSealError.revoked) {
            try await RemoteControl.raceSealedRoutes(headStart: .zero, direct: {
                try await Task.sleep(for: .milliseconds(10))
                throw RemoteSealError.unconfirmedPairing
            }, relay: { throw RemoteSealError.revoked })
        }
    }

    @Test func aMacThatSaysItHoldsNoPairingIsAnsweredOnTheFirstChannel() async throws {
        let mac = FakeMac(), phone = Self.phone()
        try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone")
        mac.revoke(phone.id)
        let opened = Counter()
        await #expect(throws: RemoteSealError.revoked) {
            _ = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { _ = opened.next("channel"); return FakeRelay(mac: mac, namesRefusal: true) }
        }
        #expect(opened.next("channel") == 2, "one channel, not a second to be sure")
        #expect(RemoteControl.sealedFailure(RemoteRelayClosed(code: 1008, reason: RemoteRelayClosed.notPaired)) as? RemoteSealError == .revoked)
    }

    @Test func offTheMacsNetworkOnlyATailnetAddressIsTried() {
        let addresses = ["192.168.1.20", "10.0.0.4", "100.101.2.3", "127.0.0.1"]
        #expect(RemoteLocalReach(lan: true, tunnel: false).reachable(addresses) == addresses)
        #expect(RemoteLocalReach(lan: false, tunnel: true).reachable(addresses) == ["100.101.2.3", "127.0.0.1"])
        #expect(RemoteLocalReach(lan: false, tunnel: false).reachable(addresses) == ["127.0.0.1"])
        #expect(!RemoteLocalReach.isTailnet("100.128.0.1") && !RemoteLocalReach.isTailnet("100.63.0.1"))
        // The Mac listens on IPv6 too: its unique-local and link-local addresses are dialed on its network, and
        // Tailscale's IPv6 range off it.
        for address in ["fd12:3456:789a::1", "fe80::1c2b:3aff:fe4d:5e6f%en0", "fd7a:115c:a1e0::5"] {
            #expect(RemoteLocalReach.isPrivateAddress(address), "\(address)")
        }
        #expect(!RemoteLocalReach.isPrivateAddress("2001:db8::1"))
        #expect(RemoteLocalReach.isTailnet("fd7a:115c:a1e0::5") && !RemoteLocalReach.isTailnet("fd12::1"))
        #expect(RemoteLocalReach(lan: false, tunnel: true).reachable(["fd12::1", "fd7a:115c:a1e0::5"]) == ["fd7a:115c:a1e0::5"])
    }

    @Test func aMacThatRefusedAnUnsealedCallIsNotSentAnother() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(status: 403, body: ["error": "Pair this device with your Mac to use Remote Control.", "code": "PAIRING_REQUIRED"])
        }
        for _ in 0..<3 {
            do {
                _ = try await fake.client.sessions(host: "h1")
                Issue.record("expected a refusal")
            } catch let error as RemoteError {
                #expect(error.isPairingRequired)
            }
        }
        await #expect(throws: RemoteError.pairingRequired) { _ = try await fake.client.sessionEvents(host: "h1") }
        #expect(fake.requests.map(\.path) == ["/remote/hosts/h1/trpc/sessions.list"])
        // Another Mac on the account is still asked.
        _ = try? await fake.client.sessions(host: "h2")
        #expect(fake.requests.count == 2)
    }
}

/// The Mac's side of the handshake (direct-peer.ts): one open invitation, the devices it approved, and a person who
/// answers a good proof. A `hybrid` Mac answers a hello's ML-KEM key with its ciphertext; one that isn't is a Mac from
/// before ML-KEM, which ignores the key (its transcript still hashes it).
final class FakeMac: @unchecked Sendable {
    enum Answer { case allow, decline, never }
    let hostID: String
    let relayHostID = UUID().uuidString.lowercased()
    let accountID = 3
    let secret: Data
    let key = P256.KeyAgreement.PrivateKey()
    private let answer: Answer
    private let invitationOpen: Bool
    private let forgesWelcome: Bool
    let hybrid: Bool
    /// The code every sealed call is refused with: `FORBIDDEN` from a Mac that doesn't list it, `RATE_LIMITED` when the
    /// relay marked it over its limit, `PAIRING_REQUIRED` from a Mac whose binding names a key the phone lost.
    let refusal: String
    /// Its hello says it takes the post-quantum upgrade (`pqUpgrade: true`).
    let offersUpgrade: Bool
    private let state = Mutex(State())

    private struct State {
        var asked: [String] = []
        var approved: [String: Data] = [:]
        var names: [String: String] = [:]
        var hellos = 0
        var used = false
    }

    init(hostID: String = UUID().uuidString.lowercased(), secret: Data = Data((0..<32).map { _ in UInt8.random(in: 0...255) }),
         answer: Answer = .allow, invitationOpen: Bool = true, forgesWelcome: Bool = false, hybrid: Bool = true, refusal: String = "FORBIDDEN",
         offersUpgrade: Bool = false) {
        self.hostID = hostID
        self.secret = secret
        self.answer = answer
        self.invitationOpen = invitationOpen
        self.forgesWelcome = forgesWelcome
        self.hybrid = hybrid
        self.refusal = refusal
        self.offersUpgrade = offersUpgrade
    }

    var asked: [String] { state.withLock { $0.asked } }
    var approved: [String: Data] { state.withLock { $0.approved } }
    var names: [String: String] { state.withLock { $0.names } }
    var hellos: Int { state.withLock { $0.hellos } }
    func revoke(_ deviceID: String) { state.withLock { $0.approved[deviceID] = nil } }
    func approve(_ phone: RelayPairingTests.Identity) { state.withLock { $0.approved[phone.id] = phone.key.publicKey.x963Representation } }

    var asPaired: RemotePairedHost {
        RemotePairedHost(hostID: hostID, hostName: "Studio", relayHostID: relayHostID, accountID: accountID,
                         publicKey: key.publicKey.x963Representation, addresses: [], port: 21530)
    }

    /// The link the Mac shows (direct-runtime.ts `invite`): `h` only when it has a private address.
    func invitation(addresses: String?, relayHost: Bool = true) -> URL {
        var parts = URLComponents(string: "auxremote://pair")!
        parts.queryItems = [URLQueryItem(name: "v", value: "2"), URLQueryItem(name: "id", value: hostID), URLQueryItem(name: "name", value: "Studio"),
                            URLQueryItem(name: "account", value: String(accountID)), URLQueryItem(name: "pk", value: key.publicKey.x963Representation.base64URL),
                            URLQueryItem(name: "s", value: secret.base64URL)]
            + (addresses.map { [URLQueryItem(name: "h", value: $0)] } ?? []) + [URLQueryItem(name: "p", value: "21530")]
            + (relayHost ? [URLQueryItem(name: "rh", value: relayHostID)] : [])
        return parts.url!
    }

    /// One channel onto this Mac. Each step returns the frame it sends, `nil` to keep the phone waiting, or throws to end the channel.
    final class Peer: @unchecked Sendable {
        private let mac: FakeMac
        private(set) var keys: RemoteSealedKeys?
        private var pairing = false, deviceID = "", name = "", phonePublic = Data()
        private var welcomed = false, opened: UInt64 = 0, sealed: UInt64 = 0
        init(mac: FakeMac) { self.mac = mac }

        func receive(_ frame: Data) throws -> Data? {
            struct Refused: Error {}
            if welcomed, let keys { return try answer(frame, keys: keys) }
            let value = try JSONDecoder().decode(JSONValue.self, from: frame)
            guard let keys else {
                mac.state.withLock { $0.hellos += 1 }
                guard value["type"]?.string == "hello", value["v"]?.int == 2, let mode = value["mode"]?.string, mode == "resume" || mode == "pair",
                      let accountID = value["accountId"]?.int, let deviceID = value["deviceId"]?.string, let name = value["phoneName"]?.string,
                      let phonePublic = value["phonePub"]?.string.flatMap(Data.init(base64URL:)), phonePublic.count == 65,
                      let ephemeralPublic = value["ephPub"]?.string.flatMap(Data.init(base64URL:)),
                      value["nonce"]?.string.flatMap(Data.init(base64URL:))?.count == 16 else { throw Refused() }
                pairing = mode == "pair"
                if pairing {
                    guard mac.invitationOpen, !mac.state.withLock({ $0.used }), accountID == mac.accountID else { throw Refused() }
                } else {
                    guard mac.state.withLock({ $0.approved[deviceID] }) == phonePublic else { throw Refused() }
                }
                (self.deviceID, self.name, self.phonePublic) = (deviceID, String(name.prefix(64)), phonePublic)
                let ephemeral = P256.KeyAgreement.PrivateKey()
                var fields: [String: Any] = ["type": "hello", "v": 2, "hostId": mac.hostID, "deviceId": deviceID,
                    "ephPub": ephemeral.publicKey.x963Representation.base64URL, "nonce": Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64URL]
                if mac.offersUpgrade { fields["pqUpgrade"] = true }
                var kemShared: SymmetricKey?
                if mac.hybrid, let kemPub = value["kemPub"] {
                    guard let key = kemPub.string.flatMap(Data.init(base64URL:)), key.count == RemoteKEM.publicKeyBytes else { throw Refused() }
                    let sealed = try MLKEM768.PublicKey(rawRepresentation: key).encapsulate()
                    fields["kemCt"] = sealed.encapsulated.base64URL
                    kemShared = sealed.sharedSecret
                }
                let hello = try JSONSerialization.data(withJSONObject: fields)
                self.keys = RemoteSealedKeys(
                    ephemeral: try ephemeral.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: ephemeralPublic)),
                    identity: try mac.key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: phonePublic)),
                    kem: kemShared, secret: pairing ? mac.secret : nil, client: frame, host: hello)
                return hello
            }
            guard value["type"]?.string == "auth", let proof = value["proof"]?.string.flatMap(Data.init(base64URL:)), mac.forgesWelcome || keys.verify("client", proof) else { throw Refused() }
            if pairing {
                mac.state.withLock { $0.used = true; $0.asked.append(deviceID) }
                switch mac.answer {
                case .allow: mac.state.withLock { $0.approved[deviceID] = phonePublic; $0.names[deviceID] = name }
                case .decline: throw Refused()
                case .never: return nil
                }
            }
            let proofOut = mac.forgesWelcome ? Data(repeating: 1, count: 32) : keys.proof("host")
            welcomed = true
            return try JSONSerialization.data(withJSONObject: ["type": "welcome", "v": 2, "hostId": mac.hostID, "proof": proofOut.base64URL])
        }

        /// A sealed call to this Mac from before the post-quantum upgrade: it lists none of the calls these tests send
        /// (remote/handler.ts answers `FORBIDDEN`).
        private func answer(_ frame: Data, keys: RemoteSealedKeys) throws -> Data {
            let outer = try JSONDecoder().decode(RemoteWireHeader.self, from: frame)
            let bytes = Data(base64URL: outer.frame) ?? Data()
            func aad(_ role: String, dir: String) throws -> Data {
                try remoteSealedAAD(hostID: mac.hostID, phoneID: deviceID, accountID: mac.accountID, role: role,
                                    ch: outer.ch, id: outer.id, dir: dir, path: outer.path)
            }
            let box = try ChaChaPoly.SealedBox(nonce: Self.nonce(opened), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
            _ = try ChaChaPoly.open(box, using: keys.clientToHost, authenticating: aad("client", dir: outer.dir))
            opened += 1
            let body = try JSONEncoder().encode(JSONValue.object(["ch": "rpc", "id": .string(outer.id), "dir": "res", "path": .string(outer.path),
                "error": ["code": .string(mac.refusal), "message": .string("Procedure is not allowlisted: \(outer.path)")]]))
            let reply = try ChaChaPoly.seal(body, using: keys.hostToClient, nonce: Self.nonce(sealed), authenticating: aad("host", dir: "res"))
            sealed += 1
            return try JSONEncoder().encode(RemoteWireHeader(ch: "rpc", id: outer.id, dir: "res", path: outer.path,
                                                             frame: (Data(reply.ciphertext) + Data(reply.tag)).base64URL))
        }

        static func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
            try ChaChaPoly.Nonce(data: Data(repeating: 0, count: 4) + withUnsafeBytes(of: counter.bigEndian) { Data($0) })
        }
    }
}

/// One `/v2` channel as the relay carries it (relay-hub.ts): the handshake in order, its bound on pairings, and its
/// closes with their reasons.
final class FakeRelay: RemoteWire, @unchecked Sendable {
    private enum Event { case frame(Data), closed(RemoteRelayClosed) }
    private struct State {
        var inbox: [Event] = []
        var fromPhone: [JSONValue] = []
        var sealedPaths: [String] = []
        var closedByPhone = false
        var ended = false
    }
    private let peer: FakeMac.Peer
    private let limited: Bool
    private let hostGone: Bool
    /// A Mac since 660 closes a phone it holds no pairing for as `not paired`; before, it only hung up.
    private let namesRefusal: Bool
    private let pairingDeadline: Duration?
    /// A relay that changes what it carries: the phone's frames on their way to the Mac, and the Mac's on their way back.
    private let toMac: @Sendable (Data) -> Data, toPhone: @Sendable (Data) -> Data
    private let state = Mutex(State())

    init(mac: FakeMac, limited: Bool = false, hostGone: Bool = false, namesRefusal: Bool = false, pairingDeadline: Duration? = nil,
         toMac: @escaping @Sendable (Data) -> Data = { $0 }, toPhone: @escaping @Sendable (Data) -> Data = { $0 }) {
        peer = FakeMac.Peer(mac: mac)
        self.limited = limited
        self.hostGone = hostGone
        self.namesRefusal = namesRefusal
        self.pairingDeadline = pairingDeadline
        self.toMac = toMac
        self.toPhone = toPhone
    }

    var fromPhone: [JSONValue] { state.withLock { $0.fromPhone } }
    /// The path of each sealed frame the phone sent past the handshake.
    var sealedPaths: [String] { state.withLock { $0.sealedPaths } }
    var isClosed: Bool { state.withLock { $0.closedByPhone } }

    private func end(_ code: Int, _ reason: String) {
        state.withLock { if !$0.ended { $0.ended = true; $0.inbox.append(.closed(RemoteRelayClosed(code: code, reason: reason))) } }
    }

    func send(_ data: Data) async throws {
        // Past the handshake the relay carries sealed frames as they are.
        if state.withLock({ $0.fromPhone.count >= 2 }) {
            if let outer = try? JSONDecoder().decode(RemoteWireHeader.self, from: data) { state.withLock { $0.sealedPaths.append(outer.path) } }
            do {
                if let answer = try peer.receive(data) { state.withLock { $0.inbox.append(.frame(answer)) } }
            } catch { end(1011, "invalid payload") }
            return
        }
        // Version 3's handshake frames carry ML-DSA-65 keys and signatures, so they may run to 8 KiB.
        guard let value = try? JSONDecoder().decode(JSONValue.self, from: data),
              data.count <= (value["v"]?.int == 3 ? 8192 : 4096) else { return end(1008, "invalid payload") }
        let step = state.withLock { state in state.fromPhone.append(value); return state.fromPhone.count }
        guard value["type"]?.string == (step == 1 ? "hello" : "auth"), step <= 2 else { return end(1008, "invalid payload") }
        if step == 1, value["mode"]?.string == "pair", limited { return end(1013, "pairing limited") }
        if hostGone { return end(1012, RemoteRelayClosed.hostDisconnected) }
        do {
            if let answer = try peer.receive(toMac(data)) {
                state.withLock { $0.inbox.append(.frame(toPhone(answer))) }
            } else if let pairingDeadline {
                Task { try? await Task.sleep(for: pairingDeadline); self.end(1013, "pairing timed out") }
            }
        } catch {
            namesRefusal ? end(1008, RemoteRelayClosed.notPaired) : end(1012, RemoteRelayClosed.hostDisconnected)
        }
    }

    func receive() async throws -> Data {
        while true {
            let next: Event? = try state.withLock { state in
                if state.closedByPhone { throw URLError(.cancelled) }
                return state.inbox.isEmpty ? nil : state.inbox.removeFirst()
            }
            switch next {
            case .frame(let data): return data
            case .closed(let closed): throw closed
            case nil: try await Task.sleep(for: .milliseconds(2))
            }
        }
    }

    func close() { state.withLock { $0.closedByPhone = true } }
}

/// A channel the relay would not open, or a network that isn't there.
private struct DeadWire: RemoteWire {
    func send(_ data: Data) async throws { throw URLError(.badServerResponse) }
    func receive() async throws -> Data { throw URLError(.badServerResponse) }
    func close() {}
}
