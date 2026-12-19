import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

/// The Mac's and CLI's version 3 vector (apps/daemon/test/remote-pq-transcript.json): the same identity preimages and
/// the same key schedule on the phone.
@Suite("Remote Control version 3 matches the Mac and CLI")
struct RemotePqV3VectorTests {
    struct Vector: Decodable {
        let clientHelloUtf8, hostHelloUtf8, clientP256Hex, hostP256Hex, scope: String
        let accountId, generation: UInt64
        let clientMessageSha256, hostMessageSha256, sessionKeySha256: String
    }

    static let vector: Vector = {
        let url = Bundle.module.url(forResource: "remote-pq-transcript", withExtension: "json", subdirectory: "Fixtures")!
        return try! JSONDecoder().decode(Vector.self, from: Data(contentsOf: url))
    }()
    static func hex(_ data: some Sequence<UInt8>) -> String { data.map { String(format: "%02x", $0) }.joined() }
    static func bytes(_ hex: String) -> Data {
        Data(stride(from: 0, to: hex.count, by: 2).map { UInt8(hex.dropFirst($0).prefix(2), radix: 16)! })
    }

    @Test func bothIdentityPreimagesMatch() throws {
        let v = Self.vector
        for (client, expected) in [(true, v.clientMessageSha256), (false, v.hostMessageSha256)] {
            let message = try RemotePqV3.identityMessage(client: client, clientHello: Data(v.clientHelloUtf8.utf8),
                hostHello: Data(v.hostHelloUtf8.utf8), clientP256: Self.bytes(v.clientP256Hex), hostP256: Self.bytes(v.hostP256Hex),
                accountID: v.accountId, scope: v.scope, generation: v.generation)
            #expect(Self.hex(SHA256.hash(data: message)) == expected)
        }
    }

    @Test func theKeyScheduleMatches() {
        let v = Self.vector
        let keys = RemoteSealedKeys(v3: Data(repeating: 1, count: 32), identity: Data(repeating: 2, count: 32),
                                    kem: SymmetricKey(data: Data(repeating: 3, count: 32)),
                                    client: Data(v.clientHelloUtf8.utf8), host: Data(v.hostHelloUtf8.utf8))
        let joined = [keys.clientToHost, keys.hostToClient, keys.confirmation].reduce(into: Data()) { all, key in
            key.withUnsafeBytes { all.append(contentsOf: $0) }
        }
        #expect(Self.hex(SHA256.hash(data: joined)) == v.sessionKeySha256)
    }
}
