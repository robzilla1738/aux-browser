// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Fresh post-quantum installation authority generation (Secure Enclave on macOS 26+, else software seeds).
import CryptoKit
import Foundation
import Security

enum FreshAuthorityKind: Equatable {
    case pqSecureEnclave
    case pqSoftware
}

// The caller's assertion that this scope is a fresh home; validated before any key is made.
struct CallerAssertedFreshAdmission {
    let assertedFreshHome: Bool
    let scope: String

    init(assertedFreshHome: Bool, scope: String) {
        self.assertedFreshHome = assertedFreshHome
        self.scope = scope
    }

    func validate() throws {
        guard assertedFreshHome,
              scope.utf8.count == 64,
              scope.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else {
            throw EnvelopePortError.unsupportedAuthority
        }
    }
}

struct FreshAuthorityMaterial {
    let root: Data
    let keyStorage: String
    let signingPrivateRepresentation: Data
    let signingPublicRepresentation: Data
    let kemPrivateRepresentation: Data
    let kemPublicRepresentation: Data

    var initializationReply: [String: String] {
        [
            "scheme": InstallationAuthorityMetadata.Scheme.pq.rawValue,
            "sig_pub": signingPublicRepresentation.base64EncodedString(),
            "kem_pub": kemPublicRepresentation.base64EncodedString(),
        ]
    }
}

enum AuxFreshInstallationFactory {
    static var currentHost: FreshAuthorityKind {
        if #available(macOS 26.0, *), SecureEnclave.isAvailable {
            return .pqSecureEnclave
        }
        return .pqSoftware
    }

    // Secure Enclave keys are usable after first unlock on this device only, for private-key operations.
    static func secureEnclaveAccessControl() throws -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let control = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error
        ) else {
            throw error.map { $0.takeRetainedValue() as Error } ?? EnvelopePortError.unsupportedAuthority
        }
        return control
    }

    static func newRoot() -> Data {
        var bytes = Data(count: 32)
        let status = bytes.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault, 32, buffer.baseAddress!)
        }
        precondition(status == errSecSuccess, "System CSPRNG failed to generate installation root")
        return bytes
    }

    static func generate(
        kind: FreshAuthorityKind,
        root: Data,
        checkpoint: (() throws -> Void)? = nil
    ) throws -> FreshAuthorityMaterial {
        guard root.count == 32 else {
            throw EnvelopePortError.rootMismatch
        }
        try checkpoint?()
        let material: FreshAuthorityMaterial
        switch kind {
        case .pqSoftware:
            let authority = try AuxSoftwarePqAuthority.generate()
            material = FreshAuthorityMaterial(
                root: root,
                keyStorage: InstallationAuthorityMetadata.softwareKeyStorageValue,
                signingPrivateRepresentation: authority.signingRepresentation,
                signingPublicRepresentation: authority.signingPublicKey,
                kemPrivateRepresentation: authority.kemRepresentation,
                kemPublicRepresentation: authority.kemPublicKey
            )
        case .pqSecureEnclave:
            guard #available(macOS 26.0, *), SecureEnclave.isAvailable else {
                throw EnvelopePortError.unsupportedAuthority
            }
            let signingKey = try SecureEnclave.MLDSA65.PrivateKey(accessControl: secureEnclaveAccessControl())
            let kemKey = try SecureEnclave.MLKEM768.PrivateKey(accessControl: secureEnclaveAccessControl())
            let signingPublic = signingKey.publicKey.rawRepresentation
            let kemPublic = kemKey.publicKey.rawRepresentation
            guard signingPublic.count == 1952, kemPublic.count == 1184 else {
                throw EnvelopePortError.unsupportedAuthority
            }
            material = FreshAuthorityMaterial(
                root: root,
                keyStorage: InstallationAuthorityMetadata.secureEnclaveKeyStorageValue,
                signingPrivateRepresentation: signingKey.dataRepresentation,
                signingPublicRepresentation: signingPublic,
                kemPrivateRepresentation: kemKey.dataRepresentation,
                kemPublicRepresentation: kemPublic
            )
        }
        try checkpoint?()
        return material
    }

    static func prepare(
        admission: CallerAssertedFreshAdmission,
        secureEnclaveAvailable: Bool,
        macOS26Available: Bool
    ) throws -> FreshAuthorityMaterial {
        try admission.validate()
        let kind: FreshAuthorityKind = (secureEnclaveAvailable && macOS26Available)
            ? .pqSecureEnclave
            : .pqSoftware
        return try generate(kind: kind, root: newRoot())
    }
}
