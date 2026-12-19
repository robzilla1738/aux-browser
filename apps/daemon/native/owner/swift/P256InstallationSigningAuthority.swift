// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Classical P-256 ECDSA-SHA256 signing authority (DER signatures, 65-byte uncompressed X9.63 public key).
import CryptoKit
import Foundation

final class P256InstallationSigningAuthority {
    private enum Key {
        case secureEnclave(SecureEnclave.P256.Signing.PrivateKey)
        case software(P256.Signing.PrivateKey)
    }

    private let key: Key
    private let verifyingKey: P256.Signing.PublicKey
    let publicKeyRepresentation: Data

    init(metadata: InstallationAuthorityMetadata, privateRepresentation: Data, publicKeyRepresentation: Data) throws {
        guard metadata.scheme == .p256,
              publicKeyRepresentation.count == 65, publicKeyRepresentation.first == 4,
              !privateRepresentation.isEmpty else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let derivedPublic: P256.Signing.PublicKey
        switch metadata.storage {
        case .secureEnclave:
            let seKey = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: privateRepresentation)
            derivedPublic = seKey.publicKey
            self.key = .secureEnclave(seKey)
        case .software:
            // Software rows hold the raw 32-byte big-endian private scalar.
            guard privateRepresentation.count == 32 else {
                throw EnvelopePortError.unsupportedAuthority
            }
            let swKey = try P256.Signing.PrivateKey(rawRepresentation: privateRepresentation)
            derivedPublic = swKey.publicKey
            self.key = .software(swKey)
        }
        guard derivedPublic.x963Representation == publicKeyRepresentation else {
            throw EnvelopePortError.authorityMismatch
        }
        self.verifyingKey = derivedPublic
        self.publicKeyRepresentation = derivedPublic.x963Representation
    }

    func signature(for message: Data) throws -> Data {
        switch key {
        case .secureEnclave(let seKey):
            return try seKey.signature(for: message).derRepresentation
        case .software(let swKey):
            return try swKey.signature(for: message).derRepresentation
        }
    }

    func verifies(signature: Data, message: Data) -> Bool {
        guard let parsed = try? P256.Signing.ECDSASignature(derRepresentation: signature) else {
            return false
        }
        return verifyingKey.isValidSignature(parsed, for: message)
    }
}
