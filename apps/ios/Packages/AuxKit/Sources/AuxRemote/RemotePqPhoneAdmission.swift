import CryptoKit
import Foundation

/// The phone's half of the four-stage upgrade over a confirmed hybrid v2 session, for the pairing instance in force when
/// it was made. Its caller passes control frames opened by that same sealed channel, then gates ordinary calls on
/// `legacyAllowed`.
final class RemotePqPhoneAdmission {
    enum Error: Swift.Error, Equatable { case invalidV2, invalidFrame, authentication, stageReplay }
    /// The Mac's reserved sealed procedure for the four stages (pq-admission.ts `REMOTE_PQ_CONTROL_PATH`).
    static let controlPath = "remoteControl.pqUpgrade"

    struct ConfirmedV2 {
        let clientHello: Data
        let hostHello: Data
        let confirmationKey: SymmetricKey
        let hostProof: Data
        let hybrid: Bool
        /// SHA-256 of the old static P-256 shared secret used in this v2 key schedule.
        let staticSharedHash: Data

        /// Whether the Mac's hello says this session takes the upgrade (`pqUpgrade: true`). The hello's bytes are in both
        /// sides' keys, so nothing between can add or remove it; a Mac from before the upgrade never says it.
        var upgradeOffered: Bool {
            (try? JSONSerialization.jsonObject(with: hostHello) as? [String: Any])?["pqUpgrade"] as? Bool == true
        }
    }

    struct OfferFrame: Codable {
        let stage: String
        let clientMlDsa: String
        let clientNonce: String
        let signature: String
    }

    struct AcceptFrame: Codable {
        let stage: String
        let hostMlDsa: String
        let scope: String
        let generation: UInt64
        let hostNonce: String
        let offerDigest: String
        let signature: String
    }

    struct AckFrame: Codable { let stage: String; let signature: String }
    struct CommitFrame: Codable { let stage: String; let signature: String }

    private struct Offered {
        let key: MLDSA65.PrivateKey
        let fields: RemotePqMigrationTranscript.Offer
        let digest: Data
    }

    private struct Acknowledged {
        let fields: RemotePqMigrationTranscript.Full
        let offerDigest: Data
        let acceptDigest: Data
        let ackDigest: Data
    }

    private enum Stage {
        case ready, offered(Offered), acknowledged(Acknowledged), committed
    }

    private let host: RemotePairedHost
    private let phoneID: String
    private let phoneP256: Data
    private let salt: Data
    private let custody: RemotePqPhoneCustody
    private let slot: RemotePqPhoneCustody.Slot
    private let instance: UInt64
    private var stage: Stage = .ready

    init(host: RemotePairedHost, phoneID: String, phoneKey: P256.KeyAgreement.PrivateKey,
         confirmed: ConfirmedV2, custody: RemotePqPhoneCustody) throws {
        guard confirmed.hybrid,
              let client = try? JSONSerialization.jsonObject(with: confirmed.clientHello) as? [String: Any],
              let answer = try? JSONSerialization.jsonObject(with: confirmed.hostHello) as? [String: Any],
              client["type"] as? String == "hello", client["v"] as? Int == 2, ["pair", "resume"].contains(client["mode"] as? String),
              client["deviceId"] as? String == phoneID, client["accountId"] as? Int == host.accountID,
              client["phonePub"] as? String == phoneKey.publicKey.x963Representation.base64URL,
              (host.isLocal ? client["scope"] as? String == "local" : client["scope"] == nil),
              let kemText = client["kemPub"] as? String, let kem = Data(base64URL: kemText),
              kem.count == RemoteKEM.publicKeyBytes, kem.base64URL == kemText,
              (try? MLKEM768.PublicKey(rawRepresentation: kem)) != nil,
              answer["type"] as? String == "hello", answer["v"] as? Int == 2,
              answer["hostId"] as? String == host.hostID, answer["deviceId"] as? String == phoneID,
              let ciphertextText = answer["kemCt"] as? String, let ciphertext = Data(base64URL: ciphertextText),
              ciphertext.count == RemoteKEM.ciphertextBytes, ciphertext.base64URL == ciphertextText,
              host.accountID >= 0, UInt64(host.accountID) <= 9_007_199_254_740_991 else { throw Error.invalidV2 }
        guard let hostKey = try? P256.KeyAgreement.PublicKey(x963Representation: host.publicKey),
              let shared = try? phoneKey.sharedSecretFromKeyAgreement(with: hostKey),
              shared.withUnsafeBytes({ Data(SHA256.hash(data: Data($0))) }) == confirmed.staticSharedHash else {
            throw Error.authentication
        }
        let salt = Data(SHA256.hash(data: confirmed.clientHello + confirmed.hostHello))
        guard HMAC<SHA256>.isValidAuthenticationCode(confirmed.hostProof,
                authenticating: Data("host".utf8) + salt, using: confirmed.confirmationKey) else { throw Error.authentication }
        guard let slot = RemotePqPhoneCustody.Slot(host: host) else { throw Error.invalidV2 }
        self.host = host
        self.phoneID = phoneID
        phoneP256 = phoneKey.publicKey.x963Representation
        self.salt = salt
        self.custody = custody
        self.slot = slot
        instance = try custody.instance(slot: slot)
    }

    /// A pending or committed binding permits signed upgrade control, never ordinary v2 calls.
    func legacyAllowed() throws -> Bool { try custody.binding(slot: slot, instance: instance) == nil }

    func offer() throws -> OfferFrame {
        guard case .ready = stage else { throw Error.stageReplay }
        let key = try custody.identity(deviceID: phoneID)
        let fields = RemotePqMigrationTranscript.Offer(v2Salt: salt, clientP256: phoneP256,
            hostP256: host.publicKey, deviceID: phoneID, hostID: host.hostID,
            relayHostID: host.isLocal ? nil : host.relayHostID, accountID: UInt64(host.accountID),
            clientMlDsa: key.publicKey.rawRepresentation, clientNonce: randomBytes())
        let message = try RemotePqMigrationTranscript.offer(fields)
        let signature = try key.signature(for: message)
        let digest = try RemotePqMigrationTranscript.signedDigest(message: message, signature: signature)
        stage = .offered(Offered(key: key, fields: fields, digest: digest))
        return OfferFrame(stage: "offer", clientMlDsa: fields.clientMlDsa.base64URL,
            clientNonce: fields.clientNonce.base64URL, signature: signature.base64URL)
    }

    func accept(_ frame: AcceptFrame) throws -> AckFrame {
        guard case .offered(let offered) = stage else { throw Error.stageReplay }
        guard frame.stage == "accept", let hostKey = decode(frame.hostMlDsa, count: 1952),
              let hostNonce = decode(frame.hostNonce, count: 32),
              let offerDigest = decode(frame.offerDigest, count: 32), offerDigest == offered.digest,
              let signature = decode(frame.signature, count: 3309),
              let publicKey = try? MLDSA65.PublicKey(rawRepresentation: hostKey) else { throw Error.invalidFrame }
        let fields = RemotePqMigrationTranscript.Full(offer: offered.fields, scope: frame.scope,
            generation: frame.generation, hostMlDsa: hostKey, hostNonce: hostNonce)
        let message = try RemotePqMigrationTranscript.accept(fields, offerDigest: offered.digest)
        guard publicKey.isValidSignature(signature, for: message) else { throw Error.authentication }
        let candidate = candidate(fields)
        // The exact Mac scope, approval generation, and both keys must be durable before this acknowledgement leaves.
        _ = try custody.pending(candidate, instance: instance)
        let acceptDigest = try RemotePqMigrationTranscript.signedDigest(message: message, signature: signature)
        let ackMessage = try RemotePqMigrationTranscript.ack(fields, offerDigest: offered.digest, acceptDigest: acceptDigest)
        let ackSignature = try offered.key.signature(for: ackMessage)
        let ackDigest = try RemotePqMigrationTranscript.signedDigest(message: ackMessage, signature: ackSignature)
        stage = .acknowledged(Acknowledged(fields: fields, offerDigest: offered.digest,
            acceptDigest: acceptDigest, ackDigest: ackDigest))
        return AckFrame(stage: "ack", signature: ackSignature.base64URL)
    }

    func commit(_ frame: CommitFrame) throws -> RemotePqPhoneCustody.Binding {
        guard case .acknowledged(let acknowledged) = stage else { throw Error.stageReplay }
        guard frame.stage == "commit", let signature = decode(frame.signature, count: 3309),
              let publicKey = try? MLDSA65.PublicKey(rawRepresentation: acknowledged.fields.hostMlDsa) else {
            throw Error.invalidFrame
        }
        let message = try RemotePqMigrationTranscript.commit(acknowledged.fields,
            offerDigest: acknowledged.offerDigest, acceptDigest: acknowledged.acceptDigest,
            ackDigest: acknowledged.ackDigest)
        guard publicKey.isValidSignature(signature, for: message) else { throw Error.authentication }
        let saved = try custody.commit(candidate(acknowledged.fields), instance: instance)
        stage = .committed
        return saved
    }

    private func candidate(_ fields: RemotePqMigrationTranscript.Full) -> RemotePqPhoneCustody.Candidate {
        RemotePqPhoneCustody.Candidate(hostID: host.hostID, deviceID: phoneID,
            relayHostID: host.isLocal ? nil : host.relayHostID, accountID: UInt64(host.accountID),
            scope: fields.scope, generation: fields.generation,
            clientP256: phoneP256, hostP256: host.publicKey,
            clientMlDsa: fields.offer.clientMlDsa, hostMlDsa: fields.hostMlDsa)
    }

    private func decode(_ text: String, count: Int) -> Data? {
        guard let data = Data(base64URL: text), data.count == count, data.base64URL == text else { return nil }
        return data
    }

    private func randomBytes() -> Data {
        var random = SystemRandomNumberGenerator()
        return Data((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &random) })
    }
}
