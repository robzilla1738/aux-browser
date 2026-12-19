// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Secure Enclave ML-KEM-768 key-agreement authority (macOS 26+) for opening PQ root envelopes.
import CryptoKit
import Foundation

@available(macOS 26.0, *)
final class SecureEnclavePqAuthority {
    private static let wrapContext = Data("aux.wrap.dk.v2".utf8)

    private let privateKey: SecureEnclave.MLKEM768.PrivateKey
    let publicKeyRepresentation: Data

    init(metadata: InstallationAuthorityMetadata, privateRepresentation: Data, publicKeyRepresentation: Data) throws {
        guard metadata.scheme == .pq, metadata.storage == .secureEnclave,
              publicKeyRepresentation.count == 1184, !privateRepresentation.isEmpty else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let key = try SecureEnclave.MLKEM768.PrivateKey(dataRepresentation: privateRepresentation)
        let derivedPublic = key.publicKey.rawRepresentation
        guard derivedPublic.count == 1184, derivedPublic == publicKeyRepresentation else {
            throw EnvelopePortError.authorityMismatch
        }
        self.privateKey = key
        self.publicKeyRepresentation = derivedPublic
    }

    func open(_ envelope: PqDkEnvelope) throws -> Data {
        guard envelope.version == .auxV2,
              envelope.encapsulatedKey.count == PqDkEnvelope.encapsulatedKeyByteCount else {
            throw EnvelopePortError.unsupportedFormat
        }
        let shared = try privateKey.decapsulate(envelope.encapsulatedKey)
        let box = try ChaChaPoly.SealedBox(
            nonce: ChaChaPoly.Nonce(data: envelope.nonce),
            ciphertext: envelope.ciphertextAndTag.dropLast(16),
            tag: envelope.ciphertextAndTag.suffix(16)
        )
        let root = try ChaChaPoly.open(box, using: shared, authenticating: Self.wrapContext)
        guard root.count == 32 else {
            throw EnvelopePortError.rootMismatch
        }
        return root
    }
}
