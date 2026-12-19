import CryptoKit
import Foundation

/// The signed preimages for a future sealed v2 upgrade. No live Remote Control path calls this type.
/// Each stage starts with `Aux remote PQ migration v1\0` and a one-byte stage number (offer 1, accept 2, ack 3,
/// commit 4). The offer appends the v2 hello salt, both old P-256 keys, length-prefixed device/Mac/relay IDs,
/// account ID, client ML-DSA key, and client nonce. Later stages append the exact Mac custody scope, approval
/// generation, host ML-DSA key, host nonce, and SHA-256 digests of preceding signed stage messages in order.
/// The offer cannot name the scope, generation, or host PQ key before the Mac sends them. On retry, only a fresh
/// v2 salt and fresh nonces change: the durable candidate keys, scope, and generation must never be substituted.
/// The caller must verify the old paired channel, ML-DSA signatures, and durable approval before advancing a stage.
enum RemotePqMigrationTranscript {
    enum Error: Swift.Error, Equatable {
        case invalidField
    }

    struct Offer {
        let v2Salt: Data
        let clientP256: Data
        let hostP256: Data
        let deviceID: String
        let hostID: String
        let relayHostID: String?
        let accountID: UInt64
        let clientMlDsa: Data
        let clientNonce: Data
    }

    struct Full {
        let offer: Offer
        /// Exact serialized custody scope received from the Mac, not the wire hello's routing scope.
        let scope: String
        let generation: UInt64
        let hostMlDsa: Data
        let hostNonce: Data
    }

    private static let domain = Data("Aux remote PQ migration v1\0".utf8)
    private static let largestJSONInteger: UInt64 = 9_007_199_254_740_991

    static func offer(_ fields: Offer) throws -> Data {
        var data = stage(1)
        try appendOffer(fields, to: &data)
        return data
    }

    static func accept(_ fields: Full, offerDigest: Data) throws -> Data {
        var data = stage(2)
        try appendFull(fields, to: &data)
        try appendFixed(offerDigest, count: 32, to: &data)
        return data
    }

    static func ack(_ fields: Full, offerDigest: Data, acceptDigest: Data) throws -> Data {
        var data = stage(3)
        try appendFull(fields, to: &data)
        try appendFixed(offerDigest, count: 32, to: &data)
        try appendFixed(acceptDigest, count: 32, to: &data)
        return data
    }

    static func commit(_ fields: Full, offerDigest: Data, acceptDigest: Data, ackDigest: Data) throws -> Data {
        var data = stage(4)
        try appendFull(fields, to: &data)
        try appendFixed(offerDigest, count: 32, to: &data)
        try appendFixed(acceptDigest, count: 32, to: &data)
        try appendFixed(ackDigest, count: 32, to: &data)
        return data
    }

    /// Digest the exact signed preimage and verified ML-DSA-65 signature bytes, never a reserialized control frame.
    static func signedDigest(message: Data, signature: Data) throws -> Data {
        guard signature.count == 3309 else { throw Error.invalidField }
        var bytes = message
        bytes.append(signature)
        return Data(SHA256.hash(data: bytes))
    }

    private static func stage(_ value: UInt8) -> Data {
        var data = domain
        data.append(value)
        return data
    }

    private static func appendOffer(_ fields: Offer, to data: inout Data) throws {
        try appendFixed(fields.v2Salt, count: 32, to: &data)
        try appendP256(fields.clientP256, to: &data)
        try appendP256(fields.hostP256, to: &data)
        try appendSized(Data(canonicalID(fields.deviceID).utf8), to: &data)
        try appendSized(Data(canonicalID(fields.hostID).utf8), to: &data)
        let relayHostID = try fields.relayHostID.map(canonicalID) ?? ""
        try appendSized(Data(relayHostID.utf8), to: &data)
        guard fields.accountID <= largestJSONInteger else { throw Error.invalidField }
        appendInteger(fields.accountID, to: &data)
        try appendFixed(fields.clientMlDsa, count: 1952, to: &data)
        try appendFixed(fields.clientNonce, count: 32, to: &data)
    }

    private static func appendFull(_ fields: Full, to data: inout Data) throws {
        try appendOffer(fields.offer, to: &data)
        guard fields.generation > 0, fields.generation <= largestJSONInteger,
              let scopeData = fields.scope.data(using: .utf8),
              let parts = try? JSONDecoder().decode([String].self, from: scopeData), parts.count == 3,
              parts.allSatisfy({ !$0.isEmpty }),
              let canonical = try? JSONEncoder().encode(parts), canonical == scopeData else { throw Error.invalidField }
        if parts[0] == "local" {
            guard fields.offer.relayHostID == nil,
                  parts[2] == Data(SHA256.hash(data: fields.offer.hostP256)).base64URL else { throw Error.invalidField }
        } else {
            guard let relayHostID = fields.offer.relayHostID, parts[2] == relayHostID else { throw Error.invalidField }
        }
        try appendSized(scopeData, to: &data)
        appendInteger(fields.generation, to: &data)
        try appendFixed(fields.hostMlDsa, count: 1952, to: &data)
        try appendFixed(fields.hostNonce, count: 32, to: &data)
    }

    private static func canonicalID(_ value: String) throws -> String {
        guard let parsed = UUID(uuidString: value), parsed.uuidString.lowercased() == value else { throw Error.invalidField }
        return value
    }

    private static func appendP256(_ value: Data, to data: inout Data) throws {
        guard value.count == 65, (try? P256.KeyAgreement.PublicKey(x963Representation: value)) != nil else { throw Error.invalidField }
        data.append(value)
    }

    private static func appendFixed(_ value: Data, count: Int, to data: inout Data) throws {
        guard value.count == count else { throw Error.invalidField }
        data.append(value)
    }

    private static func appendSized(_ value: Data, to data: inout Data) throws {
        guard let count = UInt32(exactly: value.count) else { throw Error.invalidField }
        data.append(contentsOf: withUnsafeBytes(of: count.bigEndian, Array.init))
        data.append(value)
    }

    private static func appendInteger(_ value: UInt64, to data: inout Data) {
        data.append(contentsOf: withUnsafeBytes(of: value.bigEndian, Array.init))
    }
}
