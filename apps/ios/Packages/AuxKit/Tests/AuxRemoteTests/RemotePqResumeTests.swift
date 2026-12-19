import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

/// What a resume does with each binding state against a Mac that doesn't take the upgrade (one on the public build).
@Suite("Post-quantum resume against an older Mac")
struct RemotePqResumeTests {
    static func paired(refusal: String = "FORBIDDEN", offersUpgrade: Bool = false) -> (mac: FakeMac, phone: RelayPairingTests.Identity, host: RemotePairedHost) {
        let mac = FakeMac(refusal: refusal, offersUpgrade: offersUpgrade), phone = RelayPairingTests.phone()
        mac.approve(phone)
        return (mac, phone, mac.asPaired)
    }

    static func candidate(_ host: RemotePairedHost, phone: RelayPairingTests.Identity, custody: RemotePqPhoneCustody) throws -> RemotePqPhoneCustody.Candidate {
        RemotePqPhoneCustody.Candidate(hostID: host.hostID, deviceID: phone.id, relayHostID: host.relayHostID, accountID: UInt64(host.accountID),
            scope: "[\"incarnation-1\",\"user-1\",\"\(host.relayHostID)\"]", generation: 1,
            clientP256: phone.key.publicKey.x963Representation, hostP256: host.publicKey,
            clientMlDsa: try custody.identity(deviceID: phone.id).publicKey.rawRepresentation,
            hostMlDsa: try MLDSA65.PrivateKey().publicKey.rawRepresentation)
    }

    @Test func anUnboundPairingWithAMacThatOffersNoUpgradeCostsNothingExtra() async throws {
        let (mac, phone, host) = Self.paired(), custody = RemotePqPhoneCustody.memory()
        let relay = FakeRelay(mac: mac)
        let connection = try await RemoteControl.resume(host, identity: phone, custody: custody) { relay }
        #expect(connection.version == 2)
        await connection.close()
        // Its hello carries no `pqUpgrade`, so not one frame goes to it before the first call.
        #expect(relay.sealedPaths.isEmpty)
        #expect(try custody.binding(host: host) == nil)
    }

    @Test func aRelayCannotAddTheUpgradeOfferToTheMacsHello() async throws {
        let (mac, phone, host) = Self.paired()
        let relay = FakeRelay(mac: mac, toPhone: { frame in
            guard var hello = try? JSONSerialization.jsonObject(with: frame) as? [String: Any], hello["type"] as? String == "hello" else { return frame }
            hello["pqUpgrade"] = true
            return (try? JSONSerialization.data(withJSONObject: hello)) ?? frame
        })
        // The hello is in both sides' keys: the Mac refuses this phone's proof, and no session, let alone an offer, follows.
        await #expect(throws: (any Error).self) {
            try await RemoteControl.resume(host, identity: phone, custody: .memory()) { relay }
        }
        #expect(relay.sealedPaths.isEmpty)
    }

    @Test func aPendingBindingNeverFallsBackToOrdinaryVersion2Calls() async throws {
        let (mac, phone, host) = Self.paired(), custody = RemotePqPhoneCustody.memory()
        _ = try custody.pending(Self.candidate(host, phone: phone, custody: custody), instance: 0)
        let relay = FakeRelay(mac: mac)
        await #expect(throws: RemoteSealError.downgraded) {
            try await RemoteControl.resume(host, identity: phone, custody: custody) { relay }
        }
        #expect(relay.sealedPaths == [RemotePqPhoneAdmission.controlPath])
    }

    @Test func aRelayLimitDuringAPendingUpgradeIsOnlyThat() async throws {
        let (mac, phone, host) = Self.paired(refusal: "RATE_LIMITED"), custody = RemotePqPhoneCustody.memory()
        _ = try custody.pending(Self.candidate(host, phone: phone, custody: custody), instance: 0)
        await #expect(throws: RemoteError(code: "RATE_LIMITED", message: "Procedure is not allowlisted: \(RemotePqPhoneAdmission.controlPath)")) {
            try await RemoteControl.resume(host, identity: phone, custody: custody) { FakeRelay(mac: mac) }
        }
        #expect(try custody.binding(host: host)?.phase == .pending)
    }

    @Test(arguments: [false, true])
    func aMacBoundToAKeyThisPhoneLostAsksOnceToPairAgain(pending: Bool) async throws {
        // The phone's Keychain lost its post-quantum key (or kept only a pending binding the Mac never took): the Mac answers
        // its offer PAIRING_REQUIRED. That is the pair-again state, said once, with no ordinary call and no retry.
        let (mac, phone, host) = Self.paired(refusal: "PAIRING_REQUIRED", offersUpgrade: true), custody = RemotePqPhoneCustody.memory()
        if pending { _ = try custody.pending(Self.candidate(host, phone: phone, custody: custody), instance: 0) }
        let relays = Mutex([FakeRelay]())
        await #expect(throws: RemoteSealError.revoked) {
            try await RemoteControl.resume(host, identity: phone, custody: custody) {
                let relay = FakeRelay(mac: mac)
                relays.withLock { $0.append(relay) }
                return relay
            }
        }
        #expect(relays.withLock { $0.map(\.sealedPaths) } == [[RemotePqPhoneAdmission.controlPath]])
        #expect(RemoteControl.needsPairing(RemoteSealError.revoked))
    }

    @Test func aCommittedBindingOnlyEverSendsVersion3() async throws {
        let (mac, phone, host) = Self.paired(), custody = RemotePqPhoneCustody.memory()
        let candidate = try Self.candidate(host, phone: phone, custody: custody)
        _ = try custody.pending(candidate, instance: 0)
        _ = try custody.commit(candidate, instance: 0)
        let relays = Mutex([FakeRelay]())
        await #expect(throws: (any Error).self) {
            try await RemoteControl.resume(host, identity: phone, custody: custody) {
                let relay = FakeRelay(mac: mac)
                relays.withLock { $0.append(relay) }
                return relay
            }
        }
        // The Mac on the public build turns the version 3 hello away; nothing in version 2 is ever offered it instead.
        let hellos = relays.withLock { $0.compactMap { $0.fromPhone.first } }
        #expect(!hellos.isEmpty && hellos.allSatisfy { $0["v"]?.int == 3 })
        #expect(relays.withLock { $0.allSatisfy { $0.sealedPaths.isEmpty } })
    }

    @Test func version3RejectsABindingWithADifferentRelayHostIDBeforeSendingAnything() async throws {
        let (mac, phone, host) = Self.paired(), custody = RemotePqPhoneCustody.memory()
        let signer = try custody.identity(deviceID: phone.id)
        let otherRelayID = "99999999-9999-4999-8999-999999999999"
        let mismatched = RemotePqPhoneCustody.Candidate(
            hostID: host.hostID, deviceID: phone.id, relayHostID: otherRelayID, accountID: UInt64(host.accountID),
            scope: "[\"incarnation-1\",\"user-1\",\"\(otherRelayID)\"]", generation: 1,
            clientP256: phone.key.publicKey.x963Representation, hostP256: host.publicKey,
            clientMlDsa: signer.publicKey.rawRepresentation,
            hostMlDsa: try MLDSA65.PrivateKey().publicKey.rawRepresentation
        )
        let relay = FakeRelay(mac: mac)
        await #expect(throws: RemoteSealError.authentication) {
            try await RemoteSealedConnection.v3(wire: relay, host: host, identity: (phone.id, phone.key),
                                                binding: mismatched, signer: signer)
        }
        #expect(relay.fromPhone.isEmpty)

        // A local host must also reject any binding that carries a non-nil relayHostID.
        let localHost = RemotePairedHost(hostID: host.hostID, hostName: host.hostName,
                                         relayHostID: RemoteControl.localHostID(host.hostID), accountID: host.accountID,
                                         publicKey: host.publicKey, addresses: [], port: host.port, scope: "local")
        let localRelay = FakeRelay(mac: mac)
        await #expect(throws: RemoteSealError.authentication) {
            try await RemoteSealedConnection.v3(wire: localRelay, host: localHost, identity: (phone.id, phone.key),
                                                binding: mismatched, signer: signer)
        }
        #expect(localRelay.fromPhone.isEmpty)
    }
}
