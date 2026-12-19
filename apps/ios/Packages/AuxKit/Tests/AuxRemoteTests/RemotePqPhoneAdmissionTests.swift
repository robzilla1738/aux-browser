import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

@Suite("Phone post-quantum admission")
struct RemotePqPhoneAdmissionTests {
    private final class Items: RemotePqItemStore {
        private let values = Mutex([String: Data]())
        func read(_ account: String) -> Data? { values.withLock { $0[account] } }
        func add(_ data: Data, account: String) -> Bool {
            values.withLock { entries in
                guard entries[account] == nil else { return false }
                entries[account] = data
                return true
            }
        }
    }

    private typealias Admission = RemotePqPhoneAdmission
    private static let hostID = "22222222-2222-4222-8222-222222222222"
    private static let phoneID = "11111111-1111-4111-8111-111111111111"
    private static let relayID = "33333333-3333-4333-8333-333333333333"

    private struct Context {
        let items: Items
        let hostKey: P256.KeyAgreement.PrivateKey
        let phoneKey: P256.KeyAgreement.PrivateKey
        let host: RemotePairedHost
        let confirmed: Admission.ConfirmedV2
        let phone: Admission

        init(local: Bool = false, items: Items = Items(), hostKey: P256.KeyAgreement.PrivateKey = .init(),
             phoneKey: P256.KeyAgreement.PrivateKey = .init()) throws {
            self.items = items; self.hostKey = hostKey; self.phoneKey = phoneKey
            let host = RemotePairedHost(hostID: hostID, hostName: "Mac", relayHostID: local ? "local:\(hostID)" : relayID,
                accountID: 42, publicKey: hostKey.publicKey.x963Representation, addresses: ["192.168.1.9"],
                port: 21530, scope: local ? "local" : nil)
            self.host = host
            let phoneEphemeral = P256.KeyAgreement.PrivateKey(), hostEphemeral = P256.KeyAgreement.PrivateKey()
            let kem = try MLKEM768.PrivateKey(), sealed = try kem.publicKey.encapsulate()
            var client: [String: Any] = ["type": "hello", "v": 2, "mode": "resume", "accountId": 42,
                "deviceId": phoneID, "phonePub": phoneKey.publicKey.x963Representation.base64URL,
                "ephPub": phoneEphemeral.publicKey.x963Representation.base64URL,
                "nonce": Data(repeating: 0x31, count: 16).base64URL,
                "kemPub": kem.publicKey.rawRepresentation.base64URL]
            if local { client["scope"] = "local" }
            let clientHello = try JSONSerialization.data(withJSONObject: client)
            let hostHello = try JSONSerialization.data(withJSONObject: ["type": "hello", "v": 2,
                "hostId": hostID, "deviceId": phoneID,
                "ephPub": hostEphemeral.publicKey.x963Representation.base64URL,
                "nonce": Data(repeating: 0x52, count: 16).base64URL,
                "kemCt": sealed.encapsulated.base64URL])
            let staticShared = try phoneKey.sharedSecretFromKeyAgreement(with: hostKey.publicKey)
            let keys = RemoteSealedKeys(ephemeral: try phoneEphemeral.sharedSecretFromKeyAgreement(with: hostEphemeral.publicKey),
                identity: staticShared, kem: sealed.sharedSecret, secret: nil, client: clientHello, host: hostHello)
            let confirmed = Admission.ConfirmedV2(clientHello: clientHello, hostHello: hostHello,
                confirmationKey: keys.confirmation, hostProof: keys.proof("host"), hybrid: true,
                staticSharedHash: staticShared.withUnsafeBytes { Data(SHA256.hash(data: Data($0))) })
            self.confirmed = confirmed
            phone = try Admission(host: host, phoneID: phoneID, phoneKey: phoneKey, confirmed: confirmed, custody: RemotePqPhoneCustody(store: items))
        }

        var scope: String {
            host.isLocal ? "[\"local\",\"incarnation-1\",\"\(Data(SHA256.hash(data: host.publicKey)).base64URL)\"]"
                : "[\"incarnation-1\",\"user-1\",\"\(relayID)\"]"
        }
    }

    private struct MacResponse {
        let key: MLDSA65.PrivateKey
        let full: RemotePqMigrationTranscript.Full
        let offerDigest: Data
        let acceptDigest: Data
        let accept: Admission.AcceptFrame

        init(context: Context, offer: Admission.OfferFrame, key: MLDSA65.PrivateKey) throws {
            self.key = key
            let clientKeyBytes = try #require(Data(base64URL: offer.clientMlDsa))
            let clientKey = try MLDSA65.PublicKey(rawRepresentation: clientKeyBytes)
            let fields = RemotePqMigrationTranscript.Offer(v2Salt: Data(SHA256.hash(data: context.confirmed.clientHello + context.confirmed.hostHello)),
                clientP256: context.phoneKey.publicKey.x963Representation, hostP256: context.host.publicKey,
                deviceID: phoneID, hostID: hostID, relayHostID: context.host.isLocal ? nil : relayID, accountID: 42,
                clientMlDsa: clientKeyBytes, clientNonce: try #require(Data(base64URL: offer.clientNonce)))
            let offerMessage = try RemotePqMigrationTranscript.offer(fields)
            let offerSignature = try #require(Data(base64URL: offer.signature))
            #expect(clientKey.isValidSignature(offerSignature, for: offerMessage))
            offerDigest = try RemotePqMigrationTranscript.signedDigest(message: offerMessage, signature: offerSignature)
            full = RemotePqMigrationTranscript.Full(offer: fields, scope: context.scope, generation: 7,
                hostMlDsa: key.publicKey.rawRepresentation, hostNonce: Data((0..<32).map(UInt8.init)))
            let message = try RemotePqMigrationTranscript.accept(full, offerDigest: offerDigest)
            let signature = try key.signature(for: message)
            acceptDigest = try RemotePqMigrationTranscript.signedDigest(message: message, signature: signature)
            accept = Admission.AcceptFrame(stage: "accept", hostMlDsa: full.hostMlDsa.base64URL,
                scope: full.scope, generation: full.generation, hostNonce: full.hostNonce.base64URL,
                offerDigest: offerDigest.base64URL, signature: signature.base64URL)
        }

        func commit(_ ack: Admission.AckFrame) throws -> Admission.CommitFrame {
            let clientKey = try MLDSA65.PublicKey(rawRepresentation: full.offer.clientMlDsa)
            let message = try RemotePqMigrationTranscript.ack(full, offerDigest: offerDigest, acceptDigest: acceptDigest)
            let signature = try #require(Data(base64URL: ack.signature))
            #expect(clientKey.isValidSignature(signature, for: message))
            let ackDigest = try RemotePqMigrationTranscript.signedDigest(message: message, signature: signature)
            let final = try RemotePqMigrationTranscript.commit(full, offerDigest: offerDigest,
                acceptDigest: acceptDigest, ackDigest: ackDigest)
            return Admission.CommitFrame(stage: "commit", signature: try key.signature(for: final).base64URL)
        }
    }

    @Test func existingAccountPairingUpgradesWithoutAnotherPairingCode() throws {
        let context = try Context(), macKey = try MLDSA65.PrivateKey()
        #expect(try context.phone.legacyAllowed())
        let offered = try context.phone.offer()
        let response = try MacResponse(context: context, offer: offered, key: macKey)
        let ack = try context.phone.accept(response.accept)
        #expect(try !context.phone.legacyAllowed())
        #expect(try RemotePqPhoneCustody(store: context.items).binding(host: context.host)?.phase == .pending)
        #expect(try context.phone.commit(response.commit(ack)).phase == .committed)
        #expect(try !context.phone.legacyAllowed())
    }

    @Test func localPairingBindsTheOldMacKeyAndNeedsNoRelayHost() throws {
        let context = try Context(local: true), offered = try context.phone.offer()
        let response = try MacResponse(context: context, offer: offered, key: MLDSA65.PrivateKey())
        let ack = try context.phone.accept(response.accept)
        #expect(try context.phone.commit(response.commit(ack)).candidate.scope == context.scope)
        #expect(try !context.phone.legacyAllowed())
    }

    @Test func oldMacAcceptCannotBeReplayedIntoAFreshV2Session() throws {
        let first = try Context(), firstOffer = try first.phone.offer()
        let key = try MLDSA65.PrivateKey()
        let old = try MacResponse(context: first, offer: firstOffer, key: key)
        let retry = try Context(items: first.items, hostKey: first.hostKey, phoneKey: first.phoneKey)
        _ = try retry.phone.offer()
        #expect(throws: Admission.Error.invalidFrame) { try retry.phone.accept(old.accept) }
        #expect(try RemotePqPhoneCustody(store: first.items).binding(host: first.host) == nil)
    }

    @Test func oldMacCommitCannotFinishAFreshRetry() throws {
        let first = try Context(), macKey = try MLDSA65.PrivateKey()
        let offer = try first.phone.offer(), accepted = try MacResponse(context: first, offer: offer, key: macKey)
        let oldCommit = try accepted.commit(first.phone.accept(accepted.accept))
        let retry = try Context(items: first.items, hostKey: first.hostKey, phoneKey: first.phoneKey)
        let newOffer = try retry.phone.offer(), newAccept = try MacResponse(context: retry, offer: newOffer, key: macKey)
        let newAck = try retry.phone.accept(newAccept.accept)
        #expect(throws: Admission.Error.authentication) { try retry.phone.commit(oldCommit) }
        #expect(try !retry.phone.legacyAllowed())
        #expect(try retry.phone.commit(newAccept.commit(newAck)).phase == .committed)
    }

    @Test func invalidCommitCannotAdvancePending() throws {
        let context = try Context(), offered = try context.phone.offer()
        let response = try MacResponse(context: context, offer: offered, key: MLDSA65.PrivateKey())
        let ack = try context.phone.accept(response.accept)
        let wrong = Admission.CommitFrame(stage: "commit", signature: try MLDSA65.PrivateKey().signature(for: Data("wrong".utf8)).base64URL)
        #expect(throws: Admission.Error.authentication) { try context.phone.commit(wrong) }
        #expect(try !context.phone.legacyAllowed())
        #expect(try context.phone.commit(response.commit(ack)).phase == .committed)
        #expect(throws: Admission.Error.stageReplay) { try context.phone.commit(response.commit(ack)) }
    }

    @Test func pendingRetryRejectsAnotherMacKeyAndCompletesWithTheOriginal() throws {
        let first = try Context(), offered = try first.phone.offer()
        let macKey = try MLDSA65.PrivateKey()
        let accepted = try MacResponse(context: first, offer: offered, key: macKey)
        _ = try first.phone.accept(accepted.accept)
        let retry = try Context(items: first.items, hostKey: first.hostKey, phoneKey: first.phoneKey)
        let retryOffer = try retry.phone.offer()
        let substituted = try MacResponse(context: retry, offer: retryOffer, key: MLDSA65.PrivateKey())
        #expect(throws: RemotePqPhoneCustody.Error.changed) { try retry.phone.accept(substituted.accept) }
        #expect(try !retry.phone.legacyAllowed())
        let sameMac = try MacResponse(context: retry, offer: retryOffer, key: macKey)
        let ack = try retry.phone.accept(sameMac.accept)
        #expect(try retry.phone.commit(sameMac.commit(ack)).phase == .committed)
        #expect(try !retry.phone.legacyAllowed())
        let reconnect = try Context(items: first.items, hostKey: first.hostKey, phoneKey: first.phoneKey)
        #expect(try !reconnect.phone.legacyAllowed())
        let reconnectOffer = try reconnect.phone.offer()
        let again = try MacResponse(context: reconnect, offer: reconnectOffer, key: macKey)
        #expect(try reconnect.phone.commit(again.commit(reconnect.phone.accept(again.accept))).phase == .committed)
    }

    @Test func accountScopeFromAnotherRelayCannotBecomeThisPairing() throws {
        let context = try Context(), offered = try context.phone.offer()
        let response = try MacResponse(context: context, offer: offered, key: MLDSA65.PrivateKey())
        let otherScope = "[\"incarnation-1\",\"user-1\",\"44444444-4444-4444-8444-444444444444\"]"
        let signedFull = RemotePqMigrationTranscript.Full(offer: response.full.offer,
            scope: otherScope, generation: response.full.generation,
            hostMlDsa: response.full.hostMlDsa, hostNonce: response.full.hostNonce)
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) {
            try RemotePqMigrationTranscript.accept(signedFull, offerDigest: response.offerDigest)
        }
        let wrong = Admission.AcceptFrame(stage: "accept", hostMlDsa: response.accept.hostMlDsa,
            scope: otherScope,
            generation: response.accept.generation, hostNonce: response.accept.hostNonce,
            offerDigest: response.accept.offerDigest, signature: response.accept.signature)
        #expect(throws: RemotePqMigrationTranscript.Error.invalidField) { try context.phone.accept(wrong) }
        #expect(try RemotePqPhoneCustody(store: context.items).binding(host: context.host) == nil)
    }

    @Test func oldIdentityHybridAndProofAreRequiredBeforeAnyCustodyWrite() throws {
        let context = try Context()
        let downgraded = Admission.ConfirmedV2(clientHello: context.confirmed.clientHello,
            hostHello: context.confirmed.hostHello, confirmationKey: context.confirmed.confirmationKey,
            hostProof: context.confirmed.hostProof, hybrid: false, staticSharedHash: context.confirmed.staticSharedHash)
        #expect(throws: Admission.Error.invalidV2) {
            try Admission(host: context.host, phoneID: Self.phoneID, phoneKey: context.phoneKey, confirmed: downgraded, custody: RemotePqPhoneCustody(store: context.items))
        }
        let wrongProof = Admission.ConfirmedV2(clientHello: context.confirmed.clientHello,
            hostHello: context.confirmed.hostHello, confirmationKey: context.confirmed.confirmationKey,
            hostProof: Data(repeating: 0, count: 32), hybrid: true, staticSharedHash: context.confirmed.staticSharedHash)
        #expect(throws: Admission.Error.authentication) {
            try Admission(host: context.host, phoneID: Self.phoneID, phoneKey: context.phoneKey, confirmed: wrongProof, custody: RemotePqPhoneCustody(store: context.items))
        }
        let wrongMac = RemotePairedHost(hostID: Self.hostID, hostName: "Other", relayHostID: Self.relayID,
            accountID: 42, publicKey: P256.KeyAgreement.PrivateKey().publicKey.x963Representation,
            addresses: ["192.168.1.9"], port: 21530)
        #expect(throws: Admission.Error.authentication) {
            try Admission(host: wrongMac, phoneID: Self.phoneID, phoneKey: context.phoneKey, confirmed: context.confirmed, custody: RemotePqPhoneCustody(store: context.items))
        }
        #expect(try RemotePqPhoneCustody(store: context.items).binding(host: context.host) == nil)
    }
}
