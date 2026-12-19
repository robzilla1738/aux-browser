import CryptoKit
import Foundation
import Security

/// The phone's Remote Control post-quantum custody: one ML-DSA-65 identity, one pairing instance per approved pairing
/// with a Mac, and that instance's pending and committed binding. Every Keychain item is added once and never updated or
/// deleted, so a crash leaves either the record before a step or the one after it.
///
/// A pairing made before this release is instance 0. Each later pairing the Mac approves adds the next instance, so a
/// re-pair starts with no binding, while nothing in the mutable pairing record can return to an older instance or
/// clear the binding of the current one.
struct RemotePqPhoneCustody: Sendable {
    enum Error: Swift.Error, Equatable {
        case damaged, changed, missingPending, invalidCandidate
    }

    struct Identity: Codable {
        let deviceID: String
        let seed: Data
        let publicKey: Data
    }

    /// One pairing slot on a Mac: isolates account pairings (`relayHostID` + `accountID`) from local-only pairings
    /// (`relayHostID == nil`) and from pairings under a different Aux account on the same Mac.
    struct Slot: Equatable, Hashable, Sendable {
        let hostID: String
        let relayHostID: String?
        let accountID: UInt64

        init(hostID: String, relayHostID: String?, accountID: UInt64) {
            self.hostID = hostID
            self.relayHostID = relayHostID
            self.accountID = accountID
        }

        init?(host: RemotePairedHost) {
            guard host.accountID >= 0 else { return nil }
            self.init(hostID: host.hostID, relayHostID: host.isLocal ? nil : host.relayHostID, accountID: UInt64(host.accountID))
        }

        init(candidate: Candidate) {
            self.init(hostID: candidate.hostID, relayHostID: candidate.relayHostID, accountID: candidate.accountID)
        }

        var key: String {
            "\(hostID)-\(accountID)-\(relayHostID ?? "local")"
        }
    }

    /// A pairing the Mac approved: the exact invitation it answered and the session that proved the answer.
    struct Instance: Codable, Equatable {
        let hostID: String
        let sequence: UInt64
        let pairing: Data
        var relayHostID: String? = nil
        var accountID: UInt64? = nil
    }

    struct Candidate: Codable, Equatable {
        let hostID: String
        let deviceID: String
        let relayHostID: String?
        let accountID: UInt64
        /// Exact serialized custody scope supplied by the Mac, not the hello routing field.
        let scope: String
        let generation: UInt64
        let clientP256: Data
        let hostP256: Data
        let clientMlDsa: Data
        let hostMlDsa: Data
    }

    enum Phase: String, Codable { case pending, committed }
    struct Binding: Equatable {
        let phase: Phase
        let candidate: Candidate
    }

    let store: any RemotePqItemStore
    private static let identityItem = "identity-v3"
    private static func instanceItem(_ slot: Slot, _ sequence: UInt64) -> String {
        "instance-v2-\(slot.key)-" + String(format: "%016llx", sequence)
    }
    private static func bindingItem(_ phase: Phase, _ slot: Slot, _ instance: UInt64) -> String {
        "binding-v2-\(phase.rawValue)-\(slot.key)" + (instance == 0 ? "" : "-" + String(format: "%016llx", instance))
    }
    private static func legacyInstanceItem(_ hostID: String, _ sequence: UInt64) -> String {
        "instance-\(hostID)-" + String(format: "%016llx", sequence)
    }
    private static func legacyBindingItem(_ phase: Phase, _ hostID: String, _ instance: UInt64) -> String {
        "binding-\(phase.rawValue)-\(hostID)" + (instance == 0 ? "" : "-" + String(format: "%016llx", instance))
    }
    private static func valid(_ slot: Slot) -> Bool {
        canonicalID(slot.hostID) && (slot.relayHostID.map(canonicalID) ?? true) && slot.accountID <= 9_007_199_254_740_991
    }

    /// Reuses the existing phone device ID. A damaged or mismatched saved seed is never rotated implicitly.
    func identity(deviceID: String) throws -> MLDSA65.PrivateKey {
        guard Self.canonicalID(deviceID) else { throw Error.damaged }
        if let saved = try store.read(Self.identityItem) { return try privateKey(saved, deviceID: deviceID) }
        let key = try MLDSA65.PrivateKey()
        let record = Identity(deviceID: deviceID, seed: key.seedRepresentation, publicKey: key.publicKey.rawRepresentation)
        if try store.add(JSONEncoder().encode(record), account: Self.identityItem) { return key }
        guard let saved = try store.read(Self.identityItem) else { throw Error.damaged }
        return try privateKey(saved, deviceID: deviceID)
    }

    /// The pairing instance in force for one Mac pairing slot: the newest one it approved, or 0 before slot instances.
    func instance(slot: Slot) throws -> UInt64 {
        guard Self.valid(slot) else { throw Error.invalidCandidate }
        var sequence: UInt64 = 0
        while let data = try store.read(Self.instanceItem(slot, sequence + 1)) {
            guard let saved = try? JSONDecoder().decode(Instance.self, from: data),
                  saved.hostID == slot.hostID, saved.relayHostID == slot.relayHostID, saved.accountID == slot.accountID,
                  saved.sequence == sequence + 1, saved.pairing.count == 32 else { throw Error.damaged }
            sequence += 1
        }
        return sequence
    }

    func instance(host: RemotePairedHost) throws -> UInt64 {
        guard let slot = Slot(host: host) else { throw Error.invalidCandidate }
        return try instance(slot: slot)
    }

    /// Called only once the Mac's welcome proved it approved this pairing. → the new instance, with no binding yet.
    @discardableResult
    func approvedPairing(slot: Slot, pairing: Data) throws -> UInt64 {
        guard Self.valid(slot), pairing.count == 32 else { throw Error.invalidCandidate }
        while true {
            let next = try instance(slot: slot) + 1
            let record = Instance(hostID: slot.hostID, sequence: next, pairing: pairing,
                                  relayHostID: slot.relayHostID, accountID: slot.accountID)
            if try store.add(JSONEncoder().encode(record), account: Self.instanceItem(slot, next)) { return next }
        }
    }

    @discardableResult
    func approvedPairing(host: RemotePairedHost, pairing: Data) throws -> UInt64 {
        guard let slot = Slot(host: host) else { throw Error.invalidCandidate }
        return try approvedPairing(slot: slot, pairing: pairing)
    }

    /// The binding of the pairing instance in force for one Mac pairing slot.
    func binding(slot: Slot) throws -> Binding? {
        try binding(slot: slot, instance: instance(slot: slot))
    }

    func binding(host: RemotePairedHost) throws -> Binding? {
        guard let slot = Slot(host: host) else { throw Error.invalidCandidate }
        return try binding(slot: slot)
    }

    func binding(slot: Slot, instance: UInt64) throws -> Binding? {
        guard Self.valid(slot) else { throw Error.invalidCandidate }
        let pending = try store.read(Self.bindingItem(.pending, slot, instance)).map(decodeCandidate)
        let committed = try store.read(Self.bindingItem(.committed, slot, instance)).map(decodeCandidate)
        if pending != nil || committed != nil {
            return try resolveBinding(pending: pending, committed: committed, slot: slot)
        }
        guard instance == 0 else { return nil }
        return try legacyBinding(slot: slot)
    }

    func binding(host: RemotePairedHost, instance: UInt64) throws -> Binding? {
        guard let slot = Slot(host: host) else { throw Error.invalidCandidate }
        return try binding(slot: slot, instance: instance)
    }

    /// Called only after the old paired channel and offer/accept proofs have been verified.
    func pending(_ candidate: Candidate, instance: UInt64) throws -> Binding {
        try validate(candidate)
        try requireOwnKey(candidate)
        let slot = Slot(candidate: candidate)
        if let existing = try binding(slot: slot, instance: instance) {
            guard existing.candidate == candidate else { throw Error.changed }
            if instance == 0, try store.read(Self.bindingItem(.pending, slot, 0)) == nil {
                _ = try store.add(try JSONEncoder().encode(candidate), account: Self.bindingItem(.pending, slot, 0))
            }
            return existing
        }
        let saved = try JSONEncoder().encode(candidate)
        if try store.add(saved, account: Self.bindingItem(.pending, slot, instance)) {
            guard let current = try binding(slot: slot, instance: instance) else { throw Error.damaged }
            return current
        }
        guard let existing = try binding(slot: slot, instance: instance), existing.candidate == candidate else {
            throw Error.changed
        }
        return existing
    }

    /// Called only after verifying the Mac's signed commit. A crash before it leaves pending intact.
    func commit(_ candidate: Candidate, instance: UInt64) throws -> Binding {
        try validate(candidate)
        try requireOwnKey(candidate)
        let slot = Slot(candidate: candidate)
        guard let existing = try binding(slot: slot, instance: instance) else { throw Error.missingPending }
        guard existing.candidate == candidate else { throw Error.changed }
        if existing.phase == .committed { return existing }
        let saved = try JSONEncoder().encode(candidate)
        // Migrating a legacy pending binding ensures the namespaced pending record is present alongside the commit.
        if instance == 0, try store.read(Self.bindingItem(.pending, slot, 0)) == nil {
            _ = try store.add(saved, account: Self.bindingItem(.pending, slot, 0))
        }
        if try store.add(saved, account: Self.bindingItem(.committed, slot, instance)) {
            return Binding(phase: .committed, candidate: candidate)
        }
        guard let current = try binding(slot: slot, instance: instance), current.candidate == candidate,
              current.phase == .committed else { throw Error.changed }
        return current
    }

    private func resolveBinding(pending: Candidate?, committed: Candidate?, slot: Slot) throws -> Binding? {
        guard pending.map({ Slot(candidate: $0) == slot }) ?? true,
              committed.map({ Slot(candidate: $0) == slot }) ?? true else { throw Error.damaged }
        if let candidate = pending ?? committed { try requireOwnKey(candidate) }
        if let committed {
            guard pending == committed else { throw Error.damaged }
            return Binding(phase: .committed, candidate: committed)
        }
        return pending.map { Binding(phase: .pending, candidate: $0) }
    }

    /// Read-only fallback for bindings stored under legacy hostID-only keys before slot namespacing.
    private func legacyBinding(slot: Slot) throws -> Binding? {
        var legacyInstance: UInt64 = 0
        while let data = try store.read(Self.legacyInstanceItem(slot.hostID, legacyInstance + 1)) {
            guard let saved = try? JSONDecoder().decode(Instance.self, from: data),
                  saved.hostID == slot.hostID, saved.sequence == legacyInstance + 1,
                  saved.pairing.count == 32 else { throw Error.damaged }
            legacyInstance += 1
        }
        let pending = try store.read(Self.legacyBindingItem(.pending, slot.hostID, legacyInstance)).map(decodeCandidate)
        let committed = try store.read(Self.legacyBindingItem(.committed, slot.hostID, legacyInstance)).map(decodeCandidate)
        guard pending != nil || committed != nil else { return nil }
        let matchesPending = pending.map { Slot(candidate: $0) == slot } ?? false
        let matchesCommitted = committed.map { Slot(candidate: $0) == slot } ?? false
        guard matchesPending || matchesCommitted else { return nil }
        return try resolveBinding(pending: pending, committed: committed, slot: slot)
    }

    private func privateKey(_ data: Data, deviceID: String) throws -> MLDSA65.PrivateKey {
        guard let saved = try? JSONDecoder().decode(Identity.self, from: data), saved.deviceID == deviceID,
              saved.seed.count == 32, saved.publicKey.count == 1952,
              let key = try? MLDSA65.PrivateKey(seedRepresentation: saved.seed, publicKey: nil),
              key.publicKey.rawRepresentation == saved.publicKey else { throw Error.damaged }
        return key
    }

    private func requireOwnKey(_ candidate: Candidate) throws {
        guard let saved = try store.read(Self.identityItem),
              let key = try? privateKey(saved, deviceID: candidate.deviceID),
              key.publicKey.rawRepresentation == candidate.clientMlDsa else { throw Error.damaged }
    }

    private func decodeCandidate(_ data: Data) throws -> Candidate {
        guard let candidate = try? JSONDecoder().decode(Candidate.self, from: data) else { throw Error.damaged }
        do { try validate(candidate) } catch { throw Error.damaged }
        return candidate
    }

    private func validate(_ candidate: Candidate) throws {
        guard Self.canonicalID(candidate.hostID), Self.canonicalID(candidate.deviceID),
              candidate.relayHostID.map(Self.canonicalID) ?? true,
              candidate.accountID <= 9_007_199_254_740_991,
              candidate.generation > 0, candidate.generation <= 9_007_199_254_740_991,
              (try? P256.KeyAgreement.PublicKey(x963Representation: candidate.clientP256)) != nil,
              (try? P256.KeyAgreement.PublicKey(x963Representation: candidate.hostP256)) != nil,
              (try? MLDSA65.PublicKey(rawRepresentation: candidate.clientMlDsa)) != nil,
              (try? MLDSA65.PublicKey(rawRepresentation: candidate.hostMlDsa)) != nil,
              let scopeData = candidate.scope.data(using: .utf8),
              let parts = try? JSONDecoder().decode([String].self, from: scopeData), parts.count == 3,
              parts.allSatisfy({ !$0.isEmpty }),
              let canonical = try? JSONEncoder().encode(parts), canonical == scopeData else { throw Error.invalidCandidate }
        if parts[0] == "local" {
            guard candidate.relayHostID == nil,
                  parts[2] == Data(SHA256.hash(data: candidate.hostP256)).base64URL else { throw Error.invalidCandidate }
        } else {
            guard let relayHostID = candidate.relayHostID, parts[2] == relayHostID else { throw Error.invalidCandidate }
        }
    }

    static func canonicalID(_ value: String) -> Bool {
        UUID(uuidString: value)?.uuidString.lowercased() == value
    }
}

/// The Keychain service is separate from the existing P-256 pairing items.
protocol RemotePqItemStore: Sendable {
    func read(_ account: String) throws -> Data?
    /// Returns false only when an item under the same account already exists.
    func add(_ data: Data, account: String) throws -> Bool
}

struct RemotePqKeychainItems: RemotePqItemStore {
    let service: String

    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    func read(_ account: String) throws -> Data? {
        var attributes = query(account)
        attributes[kSecReturnData as String] = true
        attributes[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data else { throw RemoteSealError.keychain(status) }
        return data
    }

    func add(_ data: Data, account: String) throws -> Bool {
        var attributes = query(account)
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status == errSecDuplicateItem { return false }
        guard status == errSecSuccess else { throw RemoteSealError.keychain(status) }
        return true
    }
}
