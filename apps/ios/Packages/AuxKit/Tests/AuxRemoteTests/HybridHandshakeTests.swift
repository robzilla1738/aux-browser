import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

/// The hybrid (ML-KEM-768 + P-256) sealed handshake: the same keys as the Mac and the CLI on the shared vector, the
/// fields bound to the transcript, an older Mac still reached, and no downgrade once a pairing was hybrid.
@Suite("Hybrid key exchange")
struct HybridHandshakeTests {
    private struct Vector: Decodable {
        struct P256Keys: Decodable { let phoneStatic, macStatic, phoneEphemeral, macEphemeral, ephemeralShared, staticShared: String }
        struct MLKEM: Decodable { let seed, publicKey, ciphertext, sharedSecret: String }
        struct Case: Decodable {
            struct Expected: Decodable { let salt, clientToHost, hostToClient, confirm, clientProof, hostProof: String }
            let name, clientHello, hostHello: String
            let secret: String?
            let hybrid: Bool
            let expected: Expected
        }
        let p256: P256Keys
        let mlKem768: MLKEM
        let cases: [Case]
    }

    private static func bytes(hex: String) -> Data {
        Data(stride(from: 0, to: hex.count, by: 2).map { UInt8(hex.dropFirst($0).prefix(2), radix: 16)! })
    }
    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
    private static func hex(_ key: SymmetricKey) -> String { hex(key.withUnsafeBytes { Data($0) }) }

    /// The file the Mac's and the CLI's tests read too (Aux: apps/daemon/test/remote-hybrid-handshake.json).
    @Test func theSharedVectorGivesTheMacsAndTheCLIsKeysAndProofs() throws {
        let url = try #require(Bundle.module.url(forResource: "remote-hybrid-handshake", withExtension: "json", subdirectory: "Fixtures"))
        let vector = try JSONDecoder().decode(Vector.self, from: Data(contentsOf: url))
        // CryptoKit's seed is FIPS 203's 64 bytes (d ‖ z), as Node's `raw-seed` is: the same key from the same seed.
        let kem = try MLKEM768.PrivateKey(seedRepresentation: Self.bytes(hex: vector.mlKem768.seed), publicKey: nil)
        #expect(kem.publicKey.rawRepresentation.base64URL == vector.mlKem768.publicKey)
        let kemShared = try kem.decapsulate(try #require(Data(base64URL: vector.mlKem768.ciphertext)))
        #expect(Self.hex(kemShared) == vector.mlKem768.sharedSecret)
        func p256(_ hex: String) throws -> P256.KeyAgreement.PrivateKey { try P256.KeyAgreement.PrivateKey(rawRepresentation: Self.bytes(hex: hex)) }
        let ephemeral = try p256(vector.p256.phoneEphemeral).sharedSecretFromKeyAgreement(with: p256(vector.p256.macEphemeral).publicKey)
        let identity = try p256(vector.p256.phoneStatic).sharedSecretFromKeyAgreement(with: p256(vector.p256.macStatic).publicKey)
        #expect(Self.hex(ephemeral.withUnsafeBytes { Data($0) }) == vector.p256.ephemeralShared)
        #expect(Self.hex(identity.withUnsafeBytes { Data($0) }) == vector.p256.staticShared)
        for each in vector.cases {
            let keys = RemoteSealedKeys(ephemeral: ephemeral, identity: identity, kem: each.hybrid ? kemShared : nil,
                                        secret: each.secret.map(Self.bytes(hex:)), client: Data(each.clientHello.utf8), host: Data(each.hostHello.utf8))
            #expect([Self.hex(keys.salt), Self.hex(keys.clientToHost), Self.hex(keys.hostToClient), Self.hex(keys.confirmation),
                     Self.hex(keys.proof("client")), Self.hex(keys.proof("host"))]
                    == [each.expected.salt, each.expected.clientToHost, each.expected.hostToClient, each.expected.confirm,
                        each.expected.clientProof, each.expected.hostProof], "\(each.name)")
        }
    }

    @Test func everyHelloCarriesAKeyAndACurrentMacMakesTheSessionHybrid() async throws {
        let mac = FakeMac(), phone = RelayPairingTests.phone(), pairing = FakeRelay(mac: mac)
        #expect(try await RemoteControl.pair(over: pairing, with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: "iPhone"))
        let key = try #require(pairing.fromPhone.first?["kemPub"]?.string.flatMap(Data.init(base64URL:)))
        #expect(key.count == RemoteKEM.publicKeyBytes)
        let resuming = FakeRelay(mac: mac)
        let connection = try await RemoteControl.resume(mac.asPaired, identity: phone, custody: .memory()) { resuming }
        #expect(connection.hybrid)
        // The session keeps its two frame keys, and in version 3 the reattach key HKDF derives one way from the
        // confirmation key (none in version 2), and nothing else of the handshake: no confirmation key, ML-KEM key or secret.
        let kept = Mirror(reflecting: connection).children.compactMap(\.label)
        #expect(kept.filter { $0.lowercased().contains("key") }.sorted() == ["reattachKey", "receiveKey", "sendKey"])
        #expect(connection.reattachKey == nil)
        #expect(Set(kept).isDisjoint(with: ["keys", "confirmation", "kem", "kemShared", "material"]))
        // One-time: each handshake has a key of its own.
        #expect(resuming.fromPhone.first?["kemPub"]?.string != pairing.fromPhone.first?["kemPub"]?.string)
        await connection.close()
    }

    @Test func aMacFromBeforeMLKEMIsStillReachedUntilThePairingWasHybrid() async throws {
        let older = FakeMac(hybrid: false), phone = RelayPairingTests.phone()
        #expect(try await !RemoteControl.pair(over: FakeRelay(mac: older), with: older.asPaired, identity: phone, secret: older.secret, custody: .memory(), name: "iPhone"))
        let connection = try await RemoteControl.resume(older.asPaired, identity: phone, custody: .memory()) { FakeRelay(mac: older) }
        #expect(!connection.hybrid)
        await connection.close()
        // The same Mac, once this phone has had a hybrid session with it, may not answer with P-256 only again.
        await #expect(throws: RemoteSealError.downgraded) {
            _ = try await RemoteControl.resume(older.asPaired.after(hybridSession: true), identity: phone, custody: .memory()) { FakeRelay(mac: older) }
        }
        #expect(RemoteSealError.downgraded.stopsFallback)
    }

    @Test func aRelayThatStripsOrChangesEitherMLKEMFieldIsCaughtBeforeAnyoneIsAsked() async throws {
        @Sendable func edit(_ data: Data, _ change: (inout [String: Any]) -> Void) -> Data {
            guard var fields = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], fields["type"] as? String == "hello" else { return data }
            change(&fields)
            return (try? JSONSerialization.data(withJSONObject: fields)) ?? data
        }
        let flipped: @Sendable (Data) -> Data = { data in
            edit(data) { fields in
                guard var ciphertext = (fields["kemCt"] as? String).flatMap(Data.init(base64URL:)) else { return }
                ciphertext[7] ^= 1
                fields["kemCt"] = ciphertext.base64URL
            }
        }
        let cases: [(String, toMac: @Sendable (Data) -> Data, toPhone: @Sendable (Data) -> Data)] = [
            // The downgrade a relay would try: the Mac never sees the key and answers as an older Mac does, which this phone
            // takes for a pairing that was never hybrid; but it hashed the hello it sent, and the Mac the one it got.
            ("the phone's key stripped", { data in edit(data) { $0["kemPub"] = nil } }, { $0 }),
            ("the Mac's ciphertext stripped", { $0 }, { data in edit(data) { $0["kemCt"] = nil } }),
            ("the Mac's ciphertext altered", { $0 }, flipped),
        ]
        for (what, toMac, toPhone) in cases {
            let mac = FakeMac()
            await #expect(throws: RemotePairingError.ended, "\(what)") {
                try await RemoteControl.pair(over: FakeRelay(mac: mac, toMac: toMac, toPhone: toPhone), with: mac.asPaired,
                                             identity: RelayPairingTests.phone(), secret: mac.secret, custody: .memory(), name: "iPhone")
            }
            #expect(mac.asked.isEmpty && mac.approved.isEmpty, "\(what)")
        }
        // A ciphertext that isn't 1088 bytes is refused before this phone sends its proof.
        let mac = FakeMac()
        let short = FakeRelay(mac: mac, toPhone: { data in
            edit(data) { fields in fields["kemCt"] = (fields["kemCt"] as? String).map { String($0.dropLast(4)) } }
        })
        await #expect(throws: RemoteSealError.authentication) {
            try await RemoteControl.pair(over: short, with: mac.asPaired, identity: RelayPairingTests.phone(), secret: mac.secret, custody: .memory(), name: "iPhone")
        }
        #expect(short.fromPhone.count == 1)
    }

    @Test func aLongNameIsCutToWholeCharactersSoTheHelloFitsTheHandshakeBound() async throws {
        #expect(RemoteSealedConnection.helloName("Taylor’s iPhone") == "Taylor’s iPhone")
        #expect(RemoteSealedConnection.helloName(String(repeating: "é", count: 70)) == String(repeating: "é", count: 64))
        let family = "👨‍👩‍👧‍👦", kept = RemoteSealedConnection.helloName(String(repeating: family, count: 64))
        #expect(kept == String(repeating: family, count: 64 / family.utf16.count))
        #expect(kept.utf8.count <= 192)
        // A character can be any number of bytes: 64 of these were 2,624, which with the rest of a hybrid hello (about 1,950)
        // passed the 4096-byte bound the relay and the Mac's listener keep for a handshake frame.
        let heavy = "e" + String(repeating: "\u{301}", count: 20), long = String(repeating: heavy, count: 64)
        #expect(String(long.prefix(64)).utf8.count == 2624)
        let mac = FakeMac(), phone = RelayPairingTests.phone()
        #expect(try await RemoteControl.pair(over: FakeRelay(mac: mac), with: mac.asPaired, identity: phone, secret: mac.secret, custody: .memory(), name: long))
        #expect(mac.names[phone.id] == String(repeating: heavy, count: 3))
    }

    @Test func thePairingRemembersAHybridSessionAndOlderItemsReadAsNotYet() throws {
        let pair = RemotePairedHost(hostID: "mac", hostName: "Mac", relayHostID: "cloud", accountID: 42,
                                    publicKey: Data(repeating: 1, count: 65), addresses: ["192.168.1.9"], port: 21530)
        // An item saved before the field existed.
        let saved = try JSONSerialization.data(withJSONObject: ["hostID": "mac", "hostName": "Mac", "relayHostID": "cloud", "accountID": 42,
            "publicKey": Data(repeating: 1, count: 65).base64EncodedString(), "addresses": ["192.168.1.9"], "port": 21530])
        #expect(try JSONDecoder().decode(RemotePairedHost.self, from: saved) == pair)
        let hybrid = pair.after(hybridSession: true)
        #expect(hybrid.hybrid == true && pair.after(hybridSession: false).hybrid == nil)
        #expect(hybrid.after(hybridSession: false).hybrid == true)
        #expect(try JSONDecoder().decode(RemotePairedHost.self, from: JSONEncoder().encode(hybrid)) == hybrid)
        #expect(hybrid.withStatusAddresses(["privateAddresses": ["10.0.0.3"]])?.hybrid == true)
    }
}
