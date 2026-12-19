import CryptoKit
import Foundation
import Security
import Synchronization

enum LinkStoreItem: String, Sendable, CaseIterable {
    case identity = "phone-identity"
    case pairedMac = "paired-mac"
}

/// Where the phone keeps its identity and its paired Mac.
protocol LinkCredentialStore: AnyObject, Sendable {
    func load(_ item: LinkStoreItem) throws -> Data?
    func save(_ data: Data, for item: LinkStoreItem) throws
    func delete(_ item: LinkStoreItem) throws
}

struct LinkKeychainError: Error, Equatable {
    let status: OSStatus
}

/// Generic-password Keychain items under `service`, readable after first unlock and never synced or migrated.
final class KeychainLinkStore: LinkCredentialStore {
    let service: String

    init(service: String) {
        self.service = service
    }

    private func query(_ item: LinkStoreItem) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: item.rawValue,
        ]
    }

    func load(_ item: LinkStoreItem) throws -> Data? {
        var query = query(item)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess: return result as? Data
        case errSecItemNotFound: return nil
        default: throw LinkKeychainError(status: status)
        }
    }

    func save(_ data: Data, for item: LinkStoreItem) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query(item) as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query(item).merging(attributes) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw LinkKeychainError(status: status) }
    }

    func delete(_ item: LinkStoreItem) throws {
        let status = SecItemDelete(query(item) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw LinkKeychainError(status: status) }
    }
}

final class MemoryLinkStore: LinkCredentialStore {
    private let items = Mutex<[LinkStoreItem: Data]>([:])

    func load(_ item: LinkStoreItem) throws -> Data? {
        items.withLock { $0[item] }
    }

    func save(_ data: Data, for item: LinkStoreItem) throws {
        items.withLock { $0[item] = data }
    }

    func delete(_ item: LinkStoreItem) throws {
        items.withLock { _ = $0.removeValue(forKey: item) }
    }
}

private struct StoredIdentity: Codable {
    let phoneID: String
    let privateKey: Data
}

extension LinkCredentialStore {
    func loadPairedMac() throws -> PairedMac? {
        try load(.pairedMac).map { try LinkJSON.decoder().decode(PairedMac.self, from: $0) }
    }

    func savePairedMac(_ mac: PairedMac) throws {
        try save(LinkJSON.encoder().encode(mac), for: .pairedMac)
    }

    func loadOrCreateIdentity() throws -> LinkPhoneIdentity {
        if let data = try load(.identity) {
            let stored = try JSONDecoder().decode(StoredIdentity.self, from: data)
            return LinkPhoneIdentity(phoneID: stored.phoneID, privateKey: try .init(rawRepresentation: stored.privateKey))
        }
        return try saveIdentity(phoneID: UUID().uuidString)
    }

    /// Keeps the phone ID so the Mac can replace its old record on the next pairing.
    func rotateIdentityKey() throws {
        let phoneID = (try? loadOrCreateIdentity().phoneID) ?? UUID().uuidString
        try saveIdentity(phoneID: phoneID)
    }

    @discardableResult
    private func saveIdentity(phoneID: String) throws -> LinkPhoneIdentity {
        let identity = LinkPhoneIdentity(phoneID: phoneID, privateKey: .init())
        try save(JSONEncoder().encode(StoredIdentity(phoneID: phoneID, privateKey: identity.privateKey.rawRepresentation)), for: .identity)
        return identity
    }
}
