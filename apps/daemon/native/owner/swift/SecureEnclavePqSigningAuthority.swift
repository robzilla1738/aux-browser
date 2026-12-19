// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Secure Enclave ML-DSA-65 signing authority (macOS 26+).
import CryptoKit
import Foundation

@available(macOS 26.0, *)
final class SecureEnclavePqSigningAuthority {
    private let privateKey: SecureEnclave.MLDSA65.PrivateKey
    private let verifyingKey: MLDSA65.PublicKey
    let publicKeyRepresentation: Data

    init(metadata: InstallationAuthorityMetadata, privateRepresentation: Data, publicKeyRepresentation: Data) throws {
        guard metadata.scheme == .pq, metadata.storage == .secureEnclave,
              publicKeyRepresentation.count == 1952, !privateRepresentation.isEmpty else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let key = try SecureEnclave.MLDSA65.PrivateKey(dataRepresentation: privateRepresentation)
        let derivedPublic = key.publicKey.rawRepresentation
        guard derivedPublic.count == 1952, derivedPublic == publicKeyRepresentation else {
            throw EnvelopePortError.authorityMismatch
        }
        self.privateKey = key
        self.verifyingKey = key.publicKey
        self.publicKeyRepresentation = derivedPublic
    }

    func signature(for message: Data) throws -> Data {
        let sig = try privateKey.signature(for: message)
        guard sig.count == 3309 else {
            throw EnvelopePortError.unsupportedAuthority
        }
        return sig
    }

    func verifies(signature: Data, message: Data) -> Bool {
        guard signature.count == 3309 else {
            return false
        }
        return verifyingKey.isValidSignature(signature, for: message)
    }
}
