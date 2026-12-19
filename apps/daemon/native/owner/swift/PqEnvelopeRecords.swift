// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// The `pq_v2` root envelope that pq_v1 installations hold: ML-KEM-768
// ciphertext, nonce and ChaCha20-Poly1305 sealed root.
import Foundation

struct PqDkEnvelope: Equatable {
    enum Version: Equatable {
        case auxV2
    }

    static let scheme = "pq_v2"
    static let keyMember = "encapsulated_key"
    static let encapsulatedKeyByteCount = 1088
    static let nonceByteCount = 12
    static let ciphertextAndTagByteCount = 48
    // Parser bounds; opening needs exactly 1,088 bytes and a 32-byte plaintext.
    static let encapsulatedKeyBounds = 1...8_192
    static let ciphertextBounds = 17...4_096

    let version: Version
    let encapsulatedKey: Data
    let nonce: Data
    let ciphertextAndTag: Data

    init(version: Version, encapsulatedKey: Data, nonce: Data, ciphertextAndTag: Data) throws {
        guard Self.encapsulatedKeyBounds.contains(encapsulatedKey.count),
              nonce.count == Self.nonceByteCount,
              Self.ciphertextBounds.contains(ciphertextAndTag.count) else {
            throw EnvelopePortError.malformedRecord
        }
        self.version = version
        self.encapsulatedKey = encapsulatedKey
        self.nonce = nonce
        self.ciphertextAndTag = ciphertextAndTag
    }

    init(json: Data) throws {
        let fields = try DkEnvelopeCodec.decode(json, scheme: Self.scheme, keyMember: Self.keyMember,
                                                keyBytes: Self.encapsulatedKeyBounds,
                                                ciphertextBytes: Self.ciphertextBounds)
        try self.init(version: .auxV2, encapsulatedKey: fields.key, nonce: fields.nonce,
                      ciphertextAndTag: fields.ciphertextAndTag)
    }

    func auxJson() throws -> Data {
        try DkEnvelopeCodec.encode(scheme: Self.scheme, keyMember: Self.keyMember,
            fields: .init(key: encapsulatedKey, nonce: nonce, ciphertextAndTag: ciphertextAndTag))
    }
}
