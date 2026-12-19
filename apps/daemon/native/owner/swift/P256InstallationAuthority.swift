// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Classical P-256 key-agreement authority for unwrapping installation root envelopes.
import CryptoKit
import Foundation

final class P256InstallationAuthority {
    private enum Key {
        case secureEnclave(SecureEnclave.P256.KeyAgreement.PrivateKey)
        case software(P256.KeyAgreement.PrivateKey)
    }

    private let key: Key
    let publicKeyRepresentation: Data

    init(metadata: InstallationAuthorityMetadata, privateRepresentation: Data, publicKeyRepresentation: Data) throws {
        guard metadata.scheme == .p256,
              publicKeyRepresentation.count == 65, publicKeyRepresentation.first == 4,
              !privateRepresentation.isEmpty else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let derivedPublic: Data
        switch metadata.storage {
        case .secureEnclave:
            let seKey = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: privateRepresentation)
            derivedPublic = seKey.publicKey.x963Representation
            self.key = .secureEnclave(seKey)
        case .software:
            // Software rows hold the raw 32-byte big-endian private scalar.
            guard privateRepresentation.count == 32 else {
                throw EnvelopePortError.unsupportedAuthority
            }
            let swKey = try P256.KeyAgreement.PrivateKey(rawRepresentation: privateRepresentation)
            derivedPublic = swKey.publicKey.x963Representation
            self.key = .software(swKey)
        }
        guard derivedPublic == publicKeyRepresentation else {
            throw EnvelopePortError.authorityMismatch
        }
        self.publicKeyRepresentation = derivedPublic
    }

    func open(_ envelope: P256DkEnvelope) throws -> Data {
        guard envelope.version == .auxV2 else {
            throw EnvelopePortError.unsupportedFormat
        }
        let peerPublic = try P256.KeyAgreement.PublicKey(x963Representation: envelope.ephemeralPublicKey)
        let shared: SharedSecret
        switch key {
        case .secureEnclave(let seKey):
            shared = try seKey.sharedSecretFromKeyAgreement(with: peerPublic)
        case .software(let swKey):
            shared = try swKey.sharedSecretFromKeyAgreement(with: peerPublic)
        }
        return try AuxNativeEnvelopeV2.open(envelope, sharedSecret: shared)
    }
}
