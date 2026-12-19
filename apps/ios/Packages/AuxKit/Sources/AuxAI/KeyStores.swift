import Foundation
import Security
import Synchronization

/// Generic-password Keychain items: one per provider, this device only, readable after first unlock.
public struct KeychainKeyStore: AIKeyStore {
    public let service: String
    public init(service: String = "com.withaux.dev.ai") { self.service = service }

    public func key(for provider: AIProviderKind) -> String? {
        var query = baseQuery(for: provider)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let key = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !key.isEmpty
        else { return nil }
        return key
    }

    /// Saves a trimmed key; `nil` or a blank key deletes the item.
    public func setKey(_ key: String?, for provider: AIProviderKind) {
        let query = baseQuery(for: provider)
        guard let key = key?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let attributes: [String: Any] = [
            kSecValueData as String: Data(key.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        }
    }

    private func baseQuery(for provider: AIProviderKind) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: provider.rawValue,
            kSecAttrSynchronizable as String: false,
        ]
    }
}

/// Keeps keys in memory only. For previews and tests.
public final class InMemoryKeyStore: AIKeyStore {
    private let storage: Mutex<[AIProviderKind: String]>

    public init(_ keys: [AIProviderKind: String] = [:]) {
        storage = Mutex(keys.compactMapValues(Self.clean))
    }

    public func key(for provider: AIProviderKind) -> String? {
        storage.withLock { $0[provider] }
    }

    public func setKey(_ key: String?, for provider: AIProviderKind) {
        storage.withLock { $0[provider] = key.flatMap(Self.clean) }
    }

    private static func clean(_ key: String) -> String? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

public extension AIKeyStore {
    /// Splits a stored key string (single key or newline/comma-separated backup keys) into unique trimmed keys.
    static func parseKeyList(_ raw: String) -> [String] {
        var seen = Set<String>()
        return raw
            .split(whereSeparator: { $0.isNewline || $0 == "," })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// All configured keys for `provider` in priority order (supports multi-key failover).
    func keys(for provider: AIProviderKind) -> [String] {
        guard let raw = key(for: provider) else { return [] }
        return Self.parseKeyList(raw)
    }

    /// Stores one or more keys for `provider` in priority order; an empty list removes the item.
    func setKeys(_ keys: [String], for provider: AIProviderKind) {
        var seen = Set<String>()
        let cleaned = keys
            .flatMap { Self.parseKeyList($0) }
            .filter { seen.insert($0).inserted }
        setKey(cleaned.isEmpty ? nil : cleaned.joined(separator: "\n"), for: provider)
    }
}
