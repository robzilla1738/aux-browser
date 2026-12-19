import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// The phone against the Mac daemon's own code (apps/ios/tools/remote-pq-mac-harness.mjs): over TCP on the private network, and
/// through the relay Worker's own code. Runs when AUX_PQ_E2E names the harness's output.
@Suite("Post-quantum Remote Control against the Mac daemon", .serialized,
       .enabled(if: ProcessInfo.processInfo.environment["AUX_PQ_E2E"] != nil))
struct RemotePqEndToEndTests {
    struct Phone: Decodable { let id, key: String }
    struct Mac: Decodable {
        let hostId, hostPub, relayHostId: String
        let accountId: Int
        let port: UInt16
        let lanPhone, relayPhone, probePhone: Phone
        let relay: String?
    }
    struct Harness: Decodable { let current, publicBuild: Mac; let control: String }
    enum Route { case lan, relay }

    static let harness: Harness = {
        let path = ProcessInfo.processInfo.environment["AUX_PQ_E2E"] ?? ""
        return try! JSONDecoder().decode(Harness.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    }()

    static func identity(_ phone: Phone) throws -> (id: String, key: P256.KeyAgreement.PrivateKey) {
        (phone.id, try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(base64URL: phone.key)!))
    }
    static func host(_ mac: Mac) -> RemotePairedHost {
        RemotePairedHost(hostID: mac.hostId, hostName: "Studio", relayHostID: mac.relayHostId, accountID: mac.accountId,
                         publicKey: Data(base64URL: mac.hostPub)!, addresses: ["127.0.0.1"], port: mac.port)
    }
    /// The channel the app opens: TCP to the Mac's listener, or the relay's `/v2` WebSocket for the Mac's relay host.
    static func wire(_ mac: Mac, _ route: Route) async throws -> any RemoteWire {
        switch route {
        case .lan:
            let wire = RemoteTCP(host: "127.0.0.1", port: mac.port)
            try await wire.start()
            return wire
        case .relay:
            var request = URLRequest(url: URL(string: "\(mac.relay!)/remote/hosts/\(mac.relayHostId)/v2")!)
            request.setValue("Bearer good-token", forHTTPHeaderField: "Authorization")
            return RemoteRelayWire(request: request, session: .shared, channel: nil)
        }
    }
    static func resume(_ mac: Mac, _ route: Route, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                       custody: RemotePqPhoneCustody) async throws -> (version: Int, answer: JSONValue) {
        let connection = try await RemoteControl.resume(host(mac), identity: identity, custody: custody) { try await wire(mac, route) }
        let channel = RemoteSealedChannel(connection: connection)
        await channel.start()
        let answer = try await channel.call("sessions.list", input: [:])
        await connection.close()
        return (connection.version, answer)
    }

    /// The session that commits the upgrade goes on serving calls; every later one is version 3, and a welcome whose
    /// ML-DSA-65 signature was changed on the way is refused with the binding kept as it was.
    func migrates(_ route: Route, phone: Phone) async throws {
        let mac = Self.harness.current, custody = RemotePqPhoneCustody.memory(), identity = try Self.identity(phone), host = Self.host(mac)
        let first = try await Self.resume(mac, route, identity: identity, custody: custody)
        #expect(first.version == 2)
        #expect(first.answer["path"]?.string == "sessions.list")
        #expect(try custody.binding(host: host)?.phase == .committed)
        let again = try await Self.resume(mac, route, identity: identity, custody: custody)
        #expect(again.version == 3)
        #expect(again.answer["path"]?.string == "sessions.list")
        await #expect(throws: (any Error).self) {
            try await RemoteControl.resume(host, identity: identity, custody: custody) { TamperedWelcome(try await Self.wire(mac, route)) }
        }
        #expect(try custody.binding(host: host)?.phase == .committed)
    }

    func pairs(_ route: Route) async throws {
        let mac = Self.harness.current, custody = RemotePqPhoneCustody.memory(), host = Self.host(mac)
        struct Invite: Decodable { let invite: String }
        let invite = try JSONDecoder().decode(Invite.self, from: try await URLSession.shared.data(from: URL(string: Self.harness.control)!).0)
        let invitation = try RemotePairingInvitation(url: URL(string: invite.invite)!)
        let phone = (id: UUID().uuidString.lowercased(), key: P256.KeyAgreement.PrivateKey())
        #expect(try await RemoteControl.pair(over: Self.wire(mac, route), with: host, identity: phone, secret: invitation.secret,
                                             custody: custody, name: "iPhone"))
        #expect(try custody.instance(host: host) == 1)
        #expect(try custody.binding(host: host)?.phase == .committed)
        #expect(try await Self.resume(mac, route, identity: phone, custody: custody).version == 3)
    }

    @Test func anExistingPairingMigratesOnTheMacsNetwork() async throws { try await migrates(.lan, phone: Self.harness.current.lanPhone) }
    @Test func anExistingPairingMigratesThroughTheRelay() async throws { try await migrates(.relay, phone: Self.harness.current.relayPhone) }
    @Test func aNewPairingOnTheMacsNetworkIsPostQuantumBeforeItsFirstCall() async throws { try await pairs(.lan) }
    @Test func aNewPairingThroughTheRelayIsPostQuantumBeforeItsFirstCall() async throws { try await pairs(.relay) }

    @Test func aPausePreservesThePairingAndOnlyAnExplicitRelayRefusalConfirmsRemoval() async throws {
        let mac = Self.harness.current
        let custody = RemotePqPhoneCustody.memory()
        let phone = try Self.identity(mac.probePhone)
        func control(_ action: String) async throws {
            var request = URLRequest(url: URL(string: "\(Self.harness.control)/\(action)")!)
            request.httpMethod = "POST"
            let (_, response) = try await URLSession.shared.data(for: request)
            try #require((response as? HTTPURLResponse)?.statusCode == 204)
        }
        func connect(_ route: Route) async throws -> Int {
            try await Self.resume(mac, route, identity: phone, custody: custody).version
        }

        #expect(try await connect(.lan) == 2)
        #expect(try await connect(.relay) == 3)
        try await control("pause")
        for route in [Route.lan, .relay] {
            do {
                _ = try await connect(route)
                Issue.record("A paused Mac answered sessions.list")
            } catch {
                #expect(!RemoteControl.needsPairing(error))
            }
        }
        try await control("resume")
        #expect(try await connect(.lan) == 3)
        #expect(try await connect(.relay) == 3)
        try await control("revoke-probe")
        await #expect(throws: RemoteSealError.unconfirmedPairing) { try await connect(.lan) }
        await #expect(throws: RemoteSealError.revoked) { try await connect(.relay) }
    }

    @Test func aMacOnThePublicBuildKeepsServingVersion2() async throws {
        let mac = Self.harness.publicBuild, custody = RemotePqPhoneCustody.memory(), identity = try Self.identity(mac.lanPhone), host = Self.host(mac)
        let first = try await Self.resume(mac, .lan, identity: identity, custody: custody)
        #expect(first.version == 2)
        #expect(first.answer["path"]?.string == "sessions.list")
        #expect(try custody.binding(host: host) == nil)
        #expect(try await Self.resume(mac, .lan, identity: identity, custody: custody).version == 2)
    }
}

/// Changes one character of the Mac's version 3 welcome signature on its way to the phone.
final class TamperedWelcome: RemoteWire, @unchecked Sendable {
    private let wire: any RemoteWire
    private let received = Mutex(0)
    init(_ wire: any RemoteWire) { self.wire = wire }
    func send(_ data: Data) async throws { try await wire.send(data) }
    func receive() async throws -> Data {
        let data = try await wire.receive()
        guard received.withLock({ $0 += 1; return $0 }) == 2 else { return data }
        var text = String(decoding: data, as: UTF8.self)
        let marker = try #require(text.range(of: "\"signature\":\""))
        text.replaceSubrange(marker.upperBound..<text.index(after: marker.upperBound), with: text[marker.upperBound] == "A" ? "B" : "A")
        return Data(text.utf8)
    }
    func close() { wire.close() }
}
