// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Scoped Data Protection Keychain store and v6 logical key family enforcement.
import CryptoKit
import Foundation
import Security

enum AuxSecureStoreError: Error {
    case scope
    case policy
}

struct AuxSecureStoreSelector: Hashable {
    let service: String
    let account: String
    let accessGroup: String

    init(service: String, account: String, accessGroup: String) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }
}

enum AuxSecureStoreRead {
    case missing
    case bytes(Data)
    case failure(OSStatus)
    case invalid
}

protocol AuxSecureStoreBoundary {
    func read(_ selector: AuxSecureStoreSelector) -> AuxSecureStoreRead
    func add(_ selector: AuxSecureStoreSelector, data: Data) -> OSStatus
    func update(_ selector: AuxSecureStoreSelector, data: Data) -> OSStatus
    func delete(_ selector: AuxSecureStoreSelector) -> OSStatus
}

struct ActualAuxSecureStoreBoundary: AuxSecureStoreBoundary {
    static let maximumValueBytes = 16_384

    init() {}

    func read(_ selector: AuxSecureStoreSelector) -> AuxSecureStoreRead {
        var query = itemQuery(selector)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(placed(query, selector) as CFDictionary, &result)
        if status == errSecItemNotFound {
            return result == nil ? .missing : .invalid
        }
        guard status == errSecSuccess else {
            return .failure(status)
        }
        guard let result, CFGetTypeID(result) == CFDataGetTypeID() else {
            return .invalid
        }
        let data = result as! CFData
        let count = CFDataGetLength(data)
        guard count >= 0, count <= Self.maximumValueBytes else {
            return .invalid
        }
        if count == 0 {
            return .bytes(Data())
        }
        guard let pointer = CFDataGetBytePtr(data) else {
            return .invalid
        }
        return .bytes(Data(bytes: pointer, count: count))
    }

    func add(_ selector: AuxSecureStoreSelector, data: Data) -> OSStatus {
        guard data.count <= Self.maximumValueBytes else {
            return errSecParam
        }
        var query = itemQuery(selector)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        query[kSecValueData as String] = data
        return SecItemAdd(placed(query, selector) as CFDictionary, nil)
    }

    func update(_ selector: AuxSecureStoreSelector, data: Data) -> OSStatus {
        guard data.count <= Self.maximumValueBytes else {
            return errSecParam
        }
        let attributes: [String: Any] = [kSecValueData as String: data]
        return SecItemUpdate(placed(itemQuery(selector), selector) as CFDictionary, attributes as CFDictionary)
    }

    func delete(_ selector: AuxSecureStoreSelector) -> OSStatus {
        SecItemDelete(placed(itemQuery(selector), selector) as CFDictionary)
    }

    private func itemQuery(_ selector: AuxSecureStoreSelector) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: selector.service,
            kSecAttrAccount as String: selector.account,
            kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail,
        ]
    }

    private func placed(_ query: [String: Any], _ selector: AuxSecureStoreSelector) -> [String: Any] {
        AuxKeychainPlacement.place(query, accessGroup: selector.accessGroup)
    }
}

struct AuxSourceKnownLogicalKeyFamilies {
    enum Access: Equatable {
        case denied
        case mutable
        case addOnly
    }

    private static let maxSafeInteger: UInt64 = 9_007_199_254_740_991

    let format: String

    private init(format: String) {
        self.format = format
    }

    static func reviewedV6() -> AuxSourceKnownLogicalKeyFamilies {
        AuxSourceKnownLogicalKeyFamilies(format: "aux.secure.logical-key-families.v6")
    }

    func access(for key: String) -> Access {
        guard Self.isPlainASCIIKey(key) else {
            return .denied
        }
        if Self.isRemotePqAddOnlyKey(key) {
            return .addOnly
        }
        return Self.isMutableFamilyKey(key) ? .mutable : .denied
    }

    private static func isPlainASCIIKey(_ key: String) -> Bool {
        let utf8 = key.utf8
        return !utf8.isEmpty && utf8.count <= 512 && utf8.allSatisfy { $0 >= 1 && $0 <= 127 }
    }

    private static func isAccount(_ value: Substring) -> Bool {
        if value == "0" {
            return true
        }
        return isPositiveSafeInteger(value)
    }

    private static func isPositiveSafeInteger(_ value: Substring) -> Bool {
        let utf8 = value.utf8
        guard let first = utf8.first, first >= 49 && first <= 57,
              utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
              let parsed = UInt64(value), parsed >= 1, parsed <= maxSafeInteger else {
            return false
        }
        return true
    }

    private static func isLowerHex64(_ value: Substring) -> Bool {
        let utf8 = value.utf8
        return utf8.count == 64 && utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102)
        }
    }

    private static func isLowerUUID(_ value: Substring) -> Bool {
        let bytes = Array(value.utf8)
        guard bytes.count == 36 else {
            return false
        }
        for (index, byte) in bytes.enumerated() {
            if index == 8 || index == 13 || index == 18 || index == 23 {
                guard byte == 45 else { return false }
            } else {
                guard (byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102) else {
                    return false
                }
            }
        }
        return true
    }

    private static func isLegacyMcpName(_ value: Substring) -> Bool {
        let utf8 = value.utf8
        guard !utf8.isEmpty, utf8.count <= 32 else {
            return false
        }
        return utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) ||
                ($0 >= 97 && $0 <= 122) || $0 == 45 || $0 == 95
        }
    }

    private static func hasAccountSuffix(_ key: String, prefix: String) -> Bool {
        key.hasPrefix(prefix) && isAccount(key.dropFirst(prefix.count))
    }

    private static func isMutableFamilyKey(_ key: String) -> Bool {
        if hasAccountSuffix(key, prefix: "aux.csk_") ||
            hasAccountSuffix(key, prefix: "aux.credentials_") ||
            hasAccountSuffix(key, prefix: "aux.models_") ||
            hasAccountSuffix(key, prefix: "aux.session.v1_") ||
            key == "aux.remote.v1.identity" ||
            hasAccountSuffix(key, prefix: "aux.remote.v1.devices_") {
            return true
        }

        let mcp = key.split(separator: ":", omittingEmptySubsequences: false)
        if mcp.count == 3, mcp[0] == "mcp" {
            return mcp[1] == "index"
                ? isAccount(mcp[2])
                : isAccount(mcp[1]) && isLegacyMcpName(mcp[2])
        }
        if mcp.count == 4, mcp[0] == "mcp", mcp[1] == "v2" {
            return mcp[2] == "index"
                ? isAccount(mcp[3])
                : isAccount(mcp[2]) && isLowerHex64(mcp[3])
        }

        let channel = key.split(separator: ".", omittingEmptySubsequences: false)
        guard channel.count == 7,
              channel[0] == "aux", channel[1] == "channel", channel[2] == "v1",
              channel[3].hasPrefix("u"), isAccount(channel[3].dropFirst()),
              isLowerUUID(channel[4]) else {
            return false
        }
        let platform = channel[5]
        let secret = channel[6]
        guard platform == "slack" || platform == "telegram" || platform == "discord" else {
            return false
        }
        return secret == "bot" || (platform == "slack" && secret == "app")
    }

    fileprivate static func isRemotePqAddOnlyKey(_ key: String) -> Bool {
        if key == "aux.remote.pq.v1.identity" {
            return true
        }
        let parts = key.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 10,
              parts[0] == "aux", parts[1] == "remote", parts[2] == "pq",
              parts[3] == "v1", parts[4] == "binding",
              parts[5] == "pending" || parts[5] == "committed",
              isAccount(parts[6]),
              isLowerHex64(parts[7]),
              isLowerUUID(parts[8]),
              isPositiveSafeInteger(parts[9]) else {
            return false
        }
        return true
    }
}

struct ReviewedAuxSecureStoreScope {
    let scope: String
    let accessGroup: String
    private let allowedLogicalKeyBytes: Set<Data>?
    private let sourceKnownFamilies: AuxSourceKnownLogicalKeyFamilies?

    init(scope: String, accessGroup: String, sourceKnownFamilies: AuxSourceKnownLogicalKeyFamilies) throws {
        try Self.validateScopeAndGroup(scope: scope, accessGroup: accessGroup)
        self.scope = scope
        self.accessGroup = accessGroup
        self.allowedLogicalKeyBytes = nil
        self.sourceKnownFamilies = sourceKnownFamilies
    }

    init(scope: String, accessGroup: String, allowedLogicalKeys: Set<String>) throws {
        try Self.validateScopeAndGroup(scope: scope, accessGroup: accessGroup)
        guard !allowedLogicalKeys.isEmpty, allowedLogicalKeys.count <= 1024,
              allowedLogicalKeys.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 512 && !$0.utf8.contains(0) }) else {
            throw AuxSecureStoreError.policy
        }
        self.scope = scope
        self.accessGroup = accessGroup
        // Exact UTF-8 bytes so Swift Unicode canonical equivalence cannot alias another Keychain row.
        self.allowedLogicalKeyBytes = Set(allowedLogicalKeys.map { Data($0.utf8) })
        self.sourceKnownFamilies = nil
    }

    func selector(_ logicalKey: String) throws -> AuxSecureStoreSelector {
        guard access(for: logicalKey) != .denied else {
            throw AuxSecureStoreError.policy
        }
        let keyHash = auxHexString(SHA256.hash(data: Data(logicalKey.utf8)))
        let item = "aux.\(scope).secure.v2.\(keyHash)"
        return AuxSecureStoreSelector(service: item, account: item, accessGroup: accessGroup)
    }

    fileprivate func access(for logicalKey: String) -> AuxSourceKnownLogicalKeyFamilies.Access {
        if let families = sourceKnownFamilies {
            return families.access(for: logicalKey)
        }
        guard let allowed = allowedLogicalKeyBytes, allowed.contains(Data(logicalKey.utf8)) else {
            return .denied
        }
        return AuxSourceKnownLogicalKeyFamilies.isRemotePqAddOnlyKey(logicalKey) ? .addOnly : .mutable
    }

    private static func validateScopeAndGroup(scope: String, accessGroup: String) throws {
        guard scope.utf8.count == 64,
              scope.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else {
            throw AuxSecureStoreError.scope
        }
        guard !accessGroup.isEmpty, accessGroup.utf8.count <= 512,
              accessGroup.contains(".aux."),
              accessGroup.utf8.allSatisfy({
                  ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) ||
                      ($0 >= 97 && $0 <= 122) || $0 == 45 || $0 == 46 || $0 == 95
              }) else {
            throw AuxSecureStoreError.scope
        }
    }
}

final class AuxSecureStoreCommandCore {
    private static let maximumValueBytes = ActualAuxSecureStoreBoundary.maximumValueBytes
    private static let maximumCommandInputBytes = 131_072
    private static let maximumCommandInputNodes = 1_000
    private static let genericFailureReply = #"{"error":"Secure storage operation failed"}"#
    private static let unknownCommandReply = #"{"error":"Unknown native secure storage command"}"#
    private static let successReply = #"{"success":true}"#
#if AUX_ATOMIC_CSK_DISPATCH
    private static let atomicCskRequiredReply = #"{"error":"Atomic CSK coordinator required"}"#
#endif

    private let executionLock = NSLock()
    private let review: ReviewedAuxSecureStoreScope
    private let boundary: AuxSecureStoreBoundary
#if AUX_ATOMIC_CSK_DISPATCH
    private let cskCoordinator: AuxAccountsCskCoordinator?
#endif

    init(review: ReviewedAuxSecureStoreScope, boundary: AuxSecureStoreBoundary) {
        self.review = review
        self.boundary = boundary
#if AUX_ATOMIC_CSK_DISPATCH
        self.cskCoordinator = nil
#endif
    }

#if AUX_ATOMIC_CSK_DISPATCH
    init(
        review: ReviewedAuxSecureStoreScope,
        boundary: AuxSecureStoreBoundary,
        installation: AuxInstallationCommandCore,
        accountHome: String,
        retainedAccountHomeDescriptor: Int32? = nil
    ) throws {
        self.review = review
        self.boundary = boundary
        self.cskCoordinator = try AuxAccountsCskCoordinator(
            home: accountHome,
            review: review,
            installation: installation,
            boundary: boundary,
            retainedHomeDescriptor: retainedAccountHomeDescriptor
        )
    }

    func withAccountRegistryLock<T>(_ body: () throws -> T) throws -> T {
        guard let cskCoordinator else {
            throw AuxAccountsCskError.unavailable
        }
        return try cskCoordinator.withAccountRegistryLock(body)
    }

    func registeredSelectedAccount(_ account: Int64, expected: Data) throws -> AuxMemoryAccountIdentity {
        guard let cskCoordinator else {
            throw AuxMemoryAccountError.unavailable
        }
        return try cskCoordinator.registeredSelectedAccount(account, expected: expected)
    }

    func registeredNativeHostProfile(_ path: String) throws -> AuxMemoryAccountIdentity {
        guard let cskCoordinator else {
            throw AuxMemoryAccountError.unavailable
        }
        return try cskCoordinator.registeredNativeHostProfile(path)
    }

    func registeredMemoryAccount(_ account: Int64, profile: UUID? = nil) throws -> AuxMemoryAccountIdentity {
        guard let cskCoordinator else {
            throw AuxMemoryAccountError.unavailable
        }
        return try cskCoordinator.registeredMemoryAccount(account, profile: profile)
    }

    func memoryRegistryMatches(_ bytes: Data) throws -> Bool {
        guard let cskCoordinator else {
            throw AuxMemoryAccountError.unavailable
        }
        return try cskCoordinator.memoryRegistryMatches(bytes)
    }
#endif

    func run(command: String, input: String) -> String {
        executionLock.lock()
        defer { executionLock.unlock() }
        switch command {
        case "secure-read":
            return runRead(input)
        case "secure-save":
            return runSave(input)
        case "secure-clear":
            return runClear(input)
        case "secure-add-absent-or-same":
            return runAddAbsentOrSame(input)
#if AUX_ATOMIC_CSK_DISPATCH
        case "csk-publish-absent-or-same":
            let status = cskCoordinator?.publish(input: input) ?? .unsupported
            return encode(["status": status.rawValue])
        case "csk-revoke-deleted-owner":
            let status = cskCoordinator?.revokeDeletedOwner(input: input) ?? .unsupported
            return encode(["status": status.rawValue])
#endif
        default:
            return Self.unknownCommandReply
        }
    }

    private func runRead(_ input: String) -> String {
        guard let object = parseInput(input),
              Set(object.keys) == ["key"],
              let key = object["key"] as? String,
              let selector = try? review.selector(key) else {
            return Self.genericFailureReply
        }
        switch boundary.read(selector) {
        case .missing:
            return #"{"data":null}"#
        case .bytes(let bytes):
            guard bytes.count <= Self.maximumValueBytes,
                  let text = String(data: bytes, encoding: .utf8) else {
                return Self.genericFailureReply
            }
            return encode(["data": text])
        case .failure, .invalid:
            return Self.genericFailureReply
        }
    }

    private func runSave(_ input: String) -> String {
        guard let object = parseInput(input),
              Set(object.keys) == ["key", "data"],
              let key = object["key"] as? String,
              let text = object["data"] as? String else {
            return Self.genericFailureReply
        }
#if AUX_ATOMIC_CSK_DISPATCH
        if key.hasPrefix("aux.csk_") {
            return Self.atomicCskRequiredReply
        }
#endif
        guard review.access(for: key) == .mutable,
              let selector = try? review.selector(key) else {
            return Self.genericFailureReply
        }
        let bytes = Data(text.utf8)
        guard bytes.count <= Self.maximumValueBytes else {
            return Self.genericFailureReply
        }
        let updateStatus = boundary.update(selector, data: bytes)
        if updateStatus == errSecSuccess {
            return Self.successReply
        }
        if updateStatus == errSecItemNotFound,
           boundary.add(selector, data: bytes) == errSecSuccess {
            return Self.successReply
        }
        return Self.genericFailureReply
    }

    private func runClear(_ input: String) -> String {
        guard let object = parseInput(input),
              Set(object.keys) == ["key"],
              let key = object["key"] as? String else {
            return Self.genericFailureReply
        }
#if AUX_ATOMIC_CSK_DISPATCH
        if key.hasPrefix("aux.csk_") {
            return Self.atomicCskRequiredReply
        }
#endif
        guard review.access(for: key) == .mutable,
              let selector = try? review.selector(key) else {
            return Self.genericFailureReply
        }
        let status = boundary.delete(selector)
        return (status == errSecSuccess || status == errSecItemNotFound)
            ? Self.successReply
            : Self.genericFailureReply
    }

    private func runAddAbsentOrSame(_ input: String) -> String {
        guard let object = parseInput(input),
              Set(object.keys) == ["key", "data"],
              let key = object["key"] as? String,
              let text = object["data"] as? String else {
            return Self.genericFailureReply
        }
#if AUX_ATOMIC_CSK_DISPATCH
        if key.hasPrefix("aux.csk_") {
            return Self.atomicCskRequiredReply
        }
#endif
        guard review.access(for: key) == .addOnly,
              let selector = try? review.selector(key) else {
            return Self.genericFailureReply
        }
        let bytes = Data(text.utf8)
        guard bytes.count <= Self.maximumValueBytes else {
            return Self.genericFailureReply
        }
        let status = boundary.add(selector, data: bytes)
        if status == errSecSuccess {
            return encode(["status": "added"])
        }
        if status == errSecDuplicateItem {
            guard case .bytes(let existing) = boundary.read(selector),
                  existing.count <= Self.maximumValueBytes else {
                return Self.genericFailureReply
            }
            return encode(["status": existing == bytes ? "same" : "changed"])
        }
        return Self.genericFailureReply
    }

    private func parseInput(_ input: String) -> [String: Any]? {
        try? strictEnvelopeObject(
            Data(input.utf8),
            maximumBytes: Self.maximumCommandInputBytes,
            maximumNodes: Self.maximumCommandInputNodes
        )
    }

    private func encode(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: object,
            options: [.sortedKeys, .withoutEscapingSlashes]
        ) else {
            return Self.genericFailureReply
        }
        return String(decoding: data, as: UTF8.self)
    }
}
