import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import AuxRemote

@Suite("Phone post-quantum custody")
struct RemotePqPhoneCustodyTests {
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
        func replace(_ data: Data, account: String) { values.withLock { $0[account] = data } }
    }

    private typealias Custody = RemotePqPhoneCustody
    private static let deviceID = "11111111-1111-4111-8111-111111111111"
    private static let hostID = "22222222-2222-4222-8222-222222222222"
    private static let relayHostID = "33333333-3333-4333-8333-333333333333"
    private static let accountSlot = Custody.Slot(hostID: hostID, relayHostID: relayHostID, accountID: 42)
    private static let localSlot = Custody.Slot(hostID: hostID, relayHostID: nil, accountID: 42)

    private static func candidate(clientKey: MLDSA65.PublicKey, hostKey: MLDSA65.PublicKey) -> Custody.Candidate {
        Custody.Candidate(hostID: hostID, deviceID: deviceID, relayHostID: relayHostID, accountID: 42,
            scope: "[\"incarnation-1\",\"user-1\",\"\(relayHostID)\"]", generation: 7,
            clientP256: P256.KeyAgreement.PrivateKey().publicKey.x963Representation,
            hostP256: P256.KeyAgreement.PrivateKey().publicKey.x963Representation,
            clientMlDsa: clientKey.rawRepresentation, hostMlDsa: hostKey.rawRepresentation)
    }

    @Test func seedSurvivesRestartAndNeverFollowsADifferentDeviceID() throws {
        let items = Items(), custody = Custody(store: items)
        let first = try custody.identity(deviceID: Self.deviceID)
        let again = try Custody(store: items).identity(deviceID: Self.deviceID)
        #expect(first.publicKey.rawRepresentation == again.publicKey.rawRepresentation)
        #expect(throws: Custody.Error.damaged) {
            try custody.identity(deviceID: "44444444-4444-4444-8444-444444444444")
        }
        let message = Data("phone identity proof".utf8)
        #expect(first.publicKey.isValidSignature(try again.signature(for: message), for: message))
        items.replace(Data("damaged".utf8), account: "identity-v3")
        #expect(throws: Custody.Error.damaged) { try custody.identity(deviceID: Self.deviceID) }
    }

    @Test func concurrentFirstUseKeepsOneIdentity() async throws {
        let custody = Custody(store: Items())
        let keys = try await withThrowingTaskGroup(of: Data.self, returning: [Data].self) { group in
            for _ in 0..<8 {
                group.addTask { try custody.identity(deviceID: Self.deviceID).publicKey.rawRepresentation }
            }
            var keys: [Data] = []
            for try await key in group { keys.append(key) }
            return keys
        }
        #expect(keys.count == 8 && Set(keys).count == 1)
    }

    @Test func pendingAndCommittedAreMonotonicAcrossRestartAndRetry() throws {
        let items = Items(), custody = Custody(store: items)
        let client = try custody.identity(deviceID: Self.deviceID)
        let candidate = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        #expect(try custody.binding(slot: Self.accountSlot) == nil)
        #expect(throws: Custody.Error.missingPending) { try custody.commit(candidate, instance: 0) }
        #expect(try custody.pending(candidate, instance: 0).phase == .pending)
        let restarted = Custody(store: items)
        #expect(try restarted.binding(slot: Self.accountSlot)?.phase == .pending)
        #expect(try restarted.pending(candidate, instance: 0).phase == .pending)
        #expect(try restarted.commit(candidate, instance: 0).phase == .committed)
        #expect(try custody.binding(slot: Self.accountSlot)?.candidate == candidate)
        #expect(try restarted.pending(candidate, instance: 0).phase == .committed)
        #expect(try restarted.commit(candidate, instance: 0).phase == .committed)
    }

    @Test func wrongHostKeyScopeOrApprovalCannotReplacePending() throws {
        let custody = Custody(store: Items())
        let client = try custody.identity(deviceID: Self.deviceID)
        let candidate = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        _ = try custody.pending(candidate, instance: 0)
        let other = Custody.Candidate(hostID: candidate.hostID, deviceID: candidate.deviceID,
            relayHostID: candidate.relayHostID, accountID: candidate.accountID, scope: candidate.scope,
            generation: candidate.generation, clientP256: candidate.clientP256, hostP256: candidate.hostP256,
            clientMlDsa: candidate.clientMlDsa, hostMlDsa: try MLDSA65.PrivateKey().publicKey.rawRepresentation)
        #expect(throws: Custody.Error.changed) { try custody.pending(other, instance: 0) }
        #expect(throws: Custody.Error.changed) { try custody.commit(other, instance: 0) }
        let wrongScope = Custody.Candidate(hostID: candidate.hostID, deviceID: candidate.deviceID,
            relayHostID: candidate.relayHostID, accountID: candidate.accountID,
            scope: "[\"incarnation-1\",\"user-1\",\"44444444-4444-4444-8444-444444444444\"]",
            generation: candidate.generation, clientP256: candidate.clientP256, hostP256: candidate.hostP256,
            clientMlDsa: candidate.clientMlDsa, hostMlDsa: candidate.hostMlDsa)
        #expect(throws: Custody.Error.invalidCandidate) { try custody.pending(wrongScope, instance: 0) }
        let newerApproval = Custody.Candidate(hostID: candidate.hostID, deviceID: candidate.deviceID,
            relayHostID: candidate.relayHostID, accountID: candidate.accountID, scope: candidate.scope,
            generation: 8, clientP256: candidate.clientP256, hostP256: candidate.hostP256,
            clientMlDsa: candidate.clientMlDsa, hostMlDsa: candidate.hostMlDsa)
        #expect(throws: Custody.Error.changed) { try custody.pending(newerApproval, instance: 0) }
    }

    @Test func bindingCannotNameAnotherPhonesPostQuantumKey() throws {
        let items = Items(), custody = Custody(store: items)
        _ = try custody.identity(deviceID: Self.deviceID)
        let foreign = Self.candidate(clientKey: try MLDSA65.PrivateKey().publicKey,
            hostKey: try MLDSA65.PrivateKey().publicKey)
        #expect(throws: Custody.Error.damaged) { try custody.pending(foreign, instance: 0) }
        #expect(items.add(try JSONEncoder().encode(foreign), account: "binding-pending-\(Self.hostID)"))
        #expect(throws: Custody.Error.damaged) { try custody.binding(slot: Self.accountSlot) }
    }

    @Test func competingPendingApprovalsCannotBothWin() async throws {
        let custody = Custody(store: Items())
        let client = try custody.identity(deviceID: Self.deviceID)
        let first = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let second = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let outcomes = await withTaskGroup(of: Bool.self, returning: [Bool].self) { group in
            for candidate in [first, second] {
                group.addTask { (try? custody.pending(candidate, instance: 0)) != nil }
            }
            var results: [Bool] = []
            for await result in group { results.append(result) }
            return results
        }
        #expect(outcomes.count == 2 && outcomes.filter { $0 }.count == 1)
        let saved = try #require(custody.binding(slot: Self.accountSlot)?.candidate)
        #expect(saved == first || saved == second)
        #expect(try custody.commit(saved, instance: 0).phase == .committed)
        #expect(throws: Custody.Error.changed) { try custody.commit(saved == first ? second : first, instance: 0) }
    }

    @Test func localApprovalUsesMacKeyHashWithoutRelayEnrollment() throws {
        let custody = Custody(store: Items())
        let client = try custody.identity(deviceID: Self.deviceID)
        let account = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let localScope = "[\"local\",\"incarnation-1\",\"\(Data(SHA256.hash(data: account.hostP256)).base64URL)\"]"
        let local = Custody.Candidate(hostID: account.hostID, deviceID: account.deviceID, relayHostID: nil,
            accountID: account.accountID, scope: localScope, generation: account.generation,
            clientP256: account.clientP256, hostP256: account.hostP256,
            clientMlDsa: account.clientMlDsa, hostMlDsa: account.hostMlDsa)
        #expect(try custody.pending(local, instance: 0).phase == .pending)
        #expect(try custody.commit(local, instance: 0).phase == .committed)
    }

    @Test func orphanedOrDamagedCommitNeverGrantsAuthority() throws {
        let items = Items(), custody = Custody(store: items)
        let client = try custody.identity(deviceID: Self.deviceID)
        let candidate = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let saved = try JSONEncoder().encode(candidate)
        #expect(items.add(saved, account: "binding-committed-\(Self.hostID)"))
        #expect(throws: Custody.Error.damaged) { try custody.binding(slot: Self.accountSlot) }
        #expect(items.add(saved, account: "binding-pending-\(Self.hostID)"))
        #expect(try custody.binding(slot: Self.accountSlot)?.phase == .committed)
        items.replace(Data("damaged".utf8), account: "binding-pending-\(Self.hostID)")
        #expect(throws: Custody.Error.damaged) { try custody.binding(slot: Self.accountSlot) }
    }

    @Test func aRepairIsANewInstanceAndTheOldBindingStaysWithItsOwn() throws {
        let items = Items(), custody = Custody(store: items)
        let client = try custody.identity(deviceID: Self.deviceID)
        let first = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        #expect(try custody.instance(slot: Self.accountSlot) == 0)
        _ = try custody.pending(first, instance: 0)
        _ = try custody.commit(first, instance: 0)
        #expect(try custody.binding(slot: Self.accountSlot)?.phase == .committed)

        // The Mac approved a new pairing: the next instance starts without a binding, the old one keeps its own.
        #expect(try custody.approvedPairing(slot: Self.accountSlot, pairing: Data(repeating: 1, count: 32)) == 1)
        #expect(try Custody(store: items).instance(slot: Self.accountSlot) == 1)
        #expect(try custody.binding(slot: Self.accountSlot) == nil)
        #expect(try custody.binding(slot: Self.accountSlot, instance: 0)?.phase == .committed)
        let second = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        _ = try custody.pending(second, instance: 1)
        #expect(try custody.commit(second, instance: 1).candidate == second)
        #expect(try custody.approvedPairing(slot: Self.accountSlot, pairing: Data(repeating: 2, count: 32)) == 2)
        #expect(try custody.binding(slot: Self.accountSlot) == nil)

        // A damaged instance record is never skipped to reach an older binding.
        items.replace(Data("damaged".utf8), account: "instance-v2-\(Self.accountSlot.key)-0000000000000002")
        #expect(throws: Custody.Error.damaged) { try custody.binding(slot: Self.accountSlot) }
    }

    @Test func localAndAccountSlotsOnTheSameMacAreIsolated() throws {
        let items = Items(), custody = Custody(store: items)
        let client = try custody.identity(deviceID: Self.deviceID)
        let accountCandidate = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let localScope = "[\"local\",\"incarnation-1\",\"\(Data(SHA256.hash(data: accountCandidate.hostP256)).base64URL)\"]"
        let localCandidate = Custody.Candidate(
            hostID: accountCandidate.hostID, deviceID: accountCandidate.deviceID, relayHostID: nil,
            accountID: accountCandidate.accountID, scope: localScope, generation: 1,
            clientP256: accountCandidate.clientP256, hostP256: accountCandidate.hostP256,
            clientMlDsa: accountCandidate.clientMlDsa, hostMlDsa: try MLDSA65.PrivateKey().publicKey.rawRepresentation
        )
        let otherAccountSlot = Custody.Slot(hostID: Self.hostID, relayHostID: "55555555-5555-4555-8555-555555555555", accountID: 99)
        let otherAccountCandidate = Custody.Candidate(
            hostID: Self.hostID, deviceID: Self.deviceID, relayHostID: otherAccountSlot.relayHostID,
            accountID: otherAccountSlot.accountID, scope: "[\"incarnation-1\",\"user-2\",\"\(otherAccountSlot.relayHostID!)\"]",
            generation: 1, clientP256: accountCandidate.clientP256, hostP256: accountCandidate.hostP256,
            clientMlDsa: accountCandidate.clientMlDsa, hostMlDsa: try MLDSA65.PrivateKey().publicKey.rawRepresentation
        )

        _ = try custody.pending(accountCandidate, instance: 0)
        _ = try custody.commit(accountCandidate, instance: 0)
        _ = try custody.pending(localCandidate, instance: 0)
        _ = try custody.commit(localCandidate, instance: 0)
        _ = try custody.pending(otherAccountCandidate, instance: 0)

        #expect(try custody.binding(slot: Self.accountSlot)?.candidate == accountCandidate)
        #expect(try custody.binding(slot: Self.localSlot)?.candidate == localCandidate)
        #expect(try custody.binding(slot: otherAccountSlot)?.phase == .pending)
        #expect(try custody.binding(slot: otherAccountSlot)?.candidate == otherAccountCandidate)

        // Re-pairing the local slot advances only the local slot's instance; account pairings remain committed.
        #expect(try custody.approvedPairing(slot: Self.localSlot, pairing: Data(repeating: 9, count: 32)) == 1)
        #expect(try custody.instance(slot: Self.localSlot) == 1)
        #expect(try custody.instance(slot: Self.accountSlot) == 0)
        #expect(try custody.binding(slot: Self.localSlot) == nil)
        #expect(try custody.binding(slot: Self.accountSlot)?.candidate == accountCandidate)
        #expect(try custody.binding(slot: otherAccountSlot)?.phase == .pending)
    }

    @Test func legacyBindingsMigrateOnReadOnlyForTheirMatchingSlotAndNeverResurrectAfterRepair() throws {
        let items = Items(), custody = Custody(store: items)
        let client = try custody.identity(deviceID: Self.deviceID)
        let legacyAccount = Self.candidate(clientKey: client.publicKey, hostKey: try MLDSA65.PrivateKey().publicKey)
        let encoded = try JSONEncoder().encode(legacyAccount)

        // Store a legacy instance-0 pending binding (pre-namespacing key layout).
        #expect(items.add(encoded, account: "binding-pending-\(Self.hostID)"))
        // Matching account slot reads it; a different slot on the same Mac does not.
        #expect(try custody.binding(slot: Self.accountSlot)?.phase == .pending)
        #expect(try custody.binding(slot: Self.accountSlot)?.candidate == legacyAccount)
        #expect(try custody.binding(slot: Self.localSlot) == nil)

        // Committing the legacy pending binding writes the v2 pending + committed records cleanly.
        #expect(try custody.commit(legacyAccount, instance: 0).phase == .committed)
        #expect(try custody.binding(slot: Self.accountSlot)?.phase == .committed)
        #expect(try custody.binding(slot: Self.localSlot) == nil)

        // Re-pairing creates v2 instance 1 and never falls back to the legacy instance 0 keys.
        #expect(try custody.approvedPairing(slot: Self.accountSlot, pairing: Data(repeating: 7, count: 32)) == 1)
        #expect(try custody.binding(slot: Self.accountSlot) == nil)
    }
}
