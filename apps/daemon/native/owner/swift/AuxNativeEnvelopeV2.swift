// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// p256_v2 root wrapping: P-256 ECDH X coordinate -> HKDF-SHA-256 (empty salt,
// info `aux.wrap.dk.v2`, 32 bytes) -> ChaCha20-Poly1305 with the same bytes as AAD.
import CryptoKit
import Foundation

enum AuxNativeEnvelopeV2 {
    private static let wrapContext = Data("aux.wrap.dk.v2".utf8)

    private static func deriveWrappingKey(sharedSecret: SharedSecret) -> SymmetricKey {
        sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: Data(),
            sharedInfo: wrapContext,
            outputByteCount: 32
        )
    }

    static func seal(root: Data, recipientPublicKey: P256.KeyAgreement.PublicKey) throws -> P256DkEnvelope {
        guard root.count == 32 else {
            throw EnvelopePortError.rootMismatch
        }
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let shared = try ephemeral.sharedSecretFromKeyAgreement(with: recipientPublicKey)
        let key = deriveWrappingKey(sharedSecret: shared)
        let sealed = try ChaChaPoly.seal(root, using: key, authenticating: wrapContext)
        return try P256DkEnvelope(
            version: .auxV2,
            ephemeralPublicKey: ephemeral.publicKey.x963Representation,
            nonce: sealed.nonce.withUnsafeBytes { Data($0) },
            ciphertextAndTag: sealed.ciphertext + sealed.tag
        )
    }

    static func open(_ envelope: P256DkEnvelope, sharedSecret: SharedSecret) throws -> Data {
        guard envelope.version == .auxV2 else {
            throw EnvelopePortError.unsupportedFormat
        }
        let key = deriveWrappingKey(sharedSecret: sharedSecret)
        let box = try ChaChaPoly.SealedBox(
            nonce: ChaChaPoly.Nonce(data: envelope.nonce),
            ciphertext: envelope.ciphertextAndTag.dropLast(16),
            tag: envelope.ciphertextAndTag.suffix(16)
        )
        let root = try ChaChaPoly.open(box, using: key, authenticating: wrapContext)
        guard root.count == 32 else {
            throw EnvelopePortError.rootMismatch
        }
        return root
    }
}
