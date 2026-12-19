import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

@Suite("Dormant Remote Control PQ migration transcript")
struct RemotePqMigrationTranscriptTests {
    private struct Vector: Decodable {
        let deviceId, hostId, relayHostId: String
        let accountId, generation: UInt64
        let clientP256, hostP256, clientMlDsa, hostMlDsa: String
        let v2SaltHex, clientNonceHex, hostNonceHex: String
        let offerDigestHex, acceptDigestHex, ackDigestHex: String
        let scope: String
        let offerMessageSha256, acceptMessageSha256, ackMessageSha256, commitMessageSha256: String
    }

    private static func bytes(_ hex: String) -> Data {
        Data(stride(from: 0, to: hex.count, by: 2).map { UInt8(hex.dropFirst($0).prefix(2), radix: 16)! })
    }

    private static func hex(_ bytes: Data) -> String {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func vector() throws -> Vector {
        let url = try #require(Bundle.module.url(forResource: "remote-pq-migration", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Vector.self, from: Data(contentsOf: url))
    }

    private static func fields(_ vector: Vector) throws -> RemotePqMigrationTranscript.Full {
        let offer = RemotePqMigrationTranscript.Offer(
            v2Salt: bytes(vector.v2SaltHex), clientP256: try #require(Data(base64URL: vector.clientP256)),
            hostP256: try #require(Data(base64URL: vector.hostP256)), deviceID: vector.deviceId,
            hostID: vector.hostId, relayHostID: vector.relayHostId, accountID: vector.accountId,
            clientMlDsa: try #require(Data(base64URL: vector.clientMlDsa)), clientNonce: bytes(vector.clientNonceHex))
        return RemotePqMigrationTranscript.Full(offer: offer, scope: vector.scope, generation: vector.generation,
            hostMlDsa: try #require(Data(base64URL: vector.hostMlDsa)), hostNonce: bytes(vector.hostNonceHex))
    }

    @Test func allFourStagesMatchTheMacAndPortableCLIVector() throws {
        let vector = try Self.vector(), fields = try Self.fields(vector)
        let offer = try RemotePqMigrationTranscript.offer(fields.offer)
        let accept = try RemotePqMigrationTranscript.accept(fields, offerDigest: Self.bytes(vector.offerDigestHex))
        let ack = try RemotePqMigrationTranscript.ack(fields, offerDigest: Self.bytes(vector.offerDigestHex),
            acceptDigest: Self.bytes(vector.acceptDigestHex))
        let commit = try RemotePqMigrationTranscript.commit(fields, offerDigest: Self.bytes(vector.offerDigestHex),
            acceptDigest: Self.bytes(vector.acceptDigestHex), ackDigest: Self.bytes(vector.ackDigestHex))
        #expect(Self.hex(Data(SHA256.hash(data: offer))) == vector.offerMessageSha256)
        #expect(Self.hex(Data(SHA256.hash(data: accept))) == vector.acceptMessageSha256)
        #expect(Self.hex(Data(SHA256.hash(data: ack))) == vector.ackMessageSha256)
        #expect(Self.hex(Data(SHA256.hash(data: commit))) == vector.commitMessageSha256)
    }

    @Test func changedApprovalAndPreviousMessageChangeTheTranscript() throws {
        let vector = try Self.vector(), fields = try Self.fields(vector)
        let digest = Self.bytes(vector.offerDigestHex)
        let original = try RemotePqMigrationTranscript.accept(fields, offerDigest: digest)
        var changedDigest = digest
        changedDigest[0] ^= 1
        #expect(try RemotePqMigrationTranscript.accept(fields, offerDigest: changedDigest) != original)
        let changedScope = RemotePqMigrationTranscript.Full(offer: fields.offer,
            scope: "[\"incarnation-2\",\"user-1\",\"\(vector.relayHostId)\"]",
            generation: fields.generation, hostMlDsa: fields.hostMlDsa, hostNonce: fields.hostNonce)
        #expect(try RemotePqMigrationTranscript.accept(changedScope, offerDigest: digest) != original)
        let wrongRelay = RemotePqMigrationTranscript.Full(offer: fields.offer,
            scope: "[\"incarnation-1\",\"user-1\",\"22222222-2222-4222-8222-222222222222\"]",
            generation: fields.generation, hostMlDsa: fields.hostMlDsa, hostNonce: fields.hostNonce)
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) {
            try RemotePqMigrationTranscript.accept(wrongRelay, offerDigest: digest)
        }
    }

    @Test func localCustodyScopeBindsThePinnedMacKey() throws {
        let vector = try Self.vector(), account = try Self.fields(vector)
        let localOffer = RemotePqMigrationTranscript.Offer(v2Salt: account.offer.v2Salt,
            clientP256: account.offer.clientP256, hostP256: account.offer.hostP256,
            deviceID: account.offer.deviceID, hostID: account.offer.hostID, relayHostID: nil,
            accountID: account.offer.accountID, clientMlDsa: account.offer.clientMlDsa,
            clientNonce: account.offer.clientNonce)
        let hash = Data(SHA256.hash(data: localOffer.hostP256)).base64URL
        let local = RemotePqMigrationTranscript.Full(offer: localOffer, scope: "[\"local\",\"incarnation-1\",\"\(hash)\"]",
            generation: 1, hostMlDsa: account.hostMlDsa, hostNonce: account.hostNonce)
        _ = try RemotePqMigrationTranscript.accept(local, offerDigest: Self.bytes(vector.offerDigestHex))
        let wrong = RemotePqMigrationTranscript.Full(offer: localOffer, scope: "[\"local\",\"incarnation-1\",\"wrong\"]",
            generation: 1, hostMlDsa: account.hostMlDsa, hostNonce: account.hostNonce)
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) {
            try RemotePqMigrationTranscript.accept(wrong, offerDigest: Self.bytes(vector.offerDigestHex))
        }
    }

    @Test func invalidIDsAndSignatureLengthAreRejected() throws {
        let vector = try Self.vector(), fields = try Self.fields(vector)
        let changed = RemotePqMigrationTranscript.Offer(v2Salt: fields.offer.v2Salt,
            clientP256: fields.offer.clientP256, hostP256: fields.offer.hostP256,
            deviceID: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", hostID: fields.offer.hostID,
            relayHostID: fields.offer.relayHostID, accountID: fields.offer.accountID,
            clientMlDsa: fields.offer.clientMlDsa, clientNonce: fields.offer.clientNonce)
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) {
            try RemotePqMigrationTranscript.offer(changed)
        }
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) {
            try RemotePqMigrationTranscript.signedDigest(message: Data(), signature: Data(repeating: 0, count: 3308))
        }
        let message = try RemotePqMigrationTranscript.offer(fields.offer)
        let signature = Data(repeating: 0xA5, count: 3309)
        var signed = message
        signed.append(signature)
        #expect(try RemotePqMigrationTranscript.signedDigest(message: message, signature: signature)
            == Data(SHA256.hash(data: signed)))
    }
}
