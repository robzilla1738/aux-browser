// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Strict record JSON reader, installation metadata and the `aux.wrap.dk.v2`
// root envelope codec shared by the pq_v2 and p256_v2 envelopes.
import Foundation

enum EnvelopePortError: Error {
    case malformedRecord
    case unsupportedFormat
    case unsupportedAuthority
    case authorityMismatch
    case rootMismatch
}

func strictEnvelopeObject(
    _ data: Data,
    maximumBytes: Int = 16_384,
    maximumNodes: Int = 1_000
) throws -> [String: Any] {
    guard !data.isEmpty, data.count <= maximumBytes,
          let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw EnvelopePortError.malformedRecord
    }
    let bytes = [UInt8](data)
    var index = 0
    var nodes = 0

    func skipWhitespace() {
        while index < bytes.count {
            let b = bytes[index]
            if b == 9 || b == 10 || b == 13 || b == 32 {
                index += 1
            } else {
                break
            }
        }
    }

    func decodeString() throws -> String {
        guard index < bytes.count, bytes[index] == 34 else {
            throw EnvelopePortError.malformedRecord
        }
        let start = index
        index += 1
        while index < bytes.count {
            let b = bytes[index]
            index += 1
            if b == 34 {
                return try JSONDecoder().decode(String.self, from: Data(bytes[start..<index]))
            }
            if b == 92 {
                guard index < bytes.count else { throw EnvelopePortError.malformedRecord }
                index += 1
            }
        }
        throw EnvelopePortError.malformedRecord
    }

    func scanValue(depth: Int) throws {
        nodes += 1
        guard depth <= 32, nodes <= maximumNodes else {
            throw EnvelopePortError.malformedRecord
        }
        skipWhitespace()
        guard index < bytes.count else {
            throw EnvelopePortError.malformedRecord
        }
        switch bytes[index] {
        case 34:
            _ = try decodeString()
        case 123:
            index += 1
            skipWhitespace()
            var seen = Set<String>()
            if index < bytes.count && bytes[index] != 125 {
                while true {
                    skipWhitespace()
                    let name = try decodeString()
                    guard seen.insert(name).inserted else {
                        throw EnvelopePortError.malformedRecord
                    }
                    skipWhitespace()
                    guard index < bytes.count, bytes[index] == 58 else {
                        throw EnvelopePortError.malformedRecord
                    }
                    index += 1
                    try scanValue(depth: depth + 1)
                    skipWhitespace()
                    if index >= bytes.count || bytes[index] != 44 {
                        break
                    }
                    index += 1
                }
            }
            guard index < bytes.count, bytes[index] == 125 else {
                throw EnvelopePortError.malformedRecord
            }
            index += 1
        case 91:
            index += 1
            skipWhitespace()
            if index < bytes.count && bytes[index] != 93 {
                while true {
                    try scanValue(depth: depth + 1)
                    skipWhitespace()
                    if index >= bytes.count || bytes[index] != 44 {
                        break
                    }
                    index += 1
                }
            }
            guard index < bytes.count, bytes[index] == 93 else {
                throw EnvelopePortError.malformedRecord
            }
            index += 1
        default:
            while index < bytes.count {
                let b = bytes[index]
                if b == 9 || b == 10 || b == 13 || b == 32 || b == 44 || b == 93 || b == 125 {
                    break
                }
                index += 1
            }
        }
    }

    try scanValue(depth: 0)
    skipWhitespace()
    guard index == bytes.count else {
        throw EnvelopePortError.malformedRecord
    }
    return object
}

struct InstallationAuthorityMetadata: Equatable {
    enum Scheme: String, Equatable {
        case p256 = "p256_v1"
        case pq = "pq_v1"
    }

    enum Storage: Equatable {
        case secureEnclave
        case software
    }

    static let softwareKeyStorageValue = "software"
    static let secureEnclaveKeyStorageValue = "secure_enclave"

    let scheme: Scheme
    let storage: Storage

    init(scheme: Scheme, storage: Storage) {
        self.scheme = scheme
        self.storage = storage
    }

    init(json: Data) throws {
        let object = try strictEnvelopeObject(json)
        let allowedKeys: Set<String> = ["scheme", "key_storage"]
        guard !object.isEmpty, Set(object.keys).isSubset(of: allowedKeys),
              let rawScheme = object["scheme"] as? String else {
            throw EnvelopePortError.malformedRecord
        }
        guard let parsedScheme = Scheme(rawValue: rawScheme) else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let parsedStorage: Storage
        if let rawStorageValue = object["key_storage"] {
            guard let rawStorage = rawStorageValue as? String else {
                throw EnvelopePortError.malformedRecord
            }
            switch rawStorage {
            case Self.softwareKeyStorageValue:
                parsedStorage = .software
            case Self.secureEnclaveKeyStorageValue:
                parsedStorage = .secureEnclave
            default:
                throw EnvelopePortError.unsupportedAuthority
            }
        } else {
            // Reviewed contract: omitted `key_storage` defaults to Secure Enclave.
            parsedStorage = .secureEnclave
        }
        self.scheme = parsedScheme
        self.storage = parsedStorage
    }
}

/// The wrappedRoot row: `{ciphertext, <key member>, format, nonce, purpose, scheme}`,
/// all strings, base64 values canonical standard base64 with padding.
enum DkEnvelopeCodec {
    static let format = "aux.wrap.dk.v2"
    static let purpose = "dk"
    static let nonceByteCount = 12

    struct Fields {
        let key: Data
        let nonce: Data
        let ciphertextAndTag: Data
    }

    static func canonicalBase64(_ value: Any?) -> Data? {
        guard let text = value as? String, let data = Data(base64Encoded: text),
              data.base64EncodedString() == text else { return nil }
        return data
    }

    /// Reads one envelope. Any other format, scheme or purpose, a missing or
    /// extra member (including the other scheme's key member) is refused.
    static func decode(_ json: Data, scheme: String, keyMember: String,
                       keyBytes: ClosedRange<Int>, ciphertextBytes: ClosedRange<Int>) throws -> Fields {
        let object = try strictEnvelopeObject(json)
        guard Set(object.keys) == ["format", "scheme", "purpose", keyMember, "nonce", "ciphertext"],
              let formatText = object["format"] as? String, let schemeText = object["scheme"] as? String,
              let purposeText = object["purpose"] as? String else {
            throw EnvelopePortError.malformedRecord
        }
        guard formatText == format, schemeText == scheme, purposeText == purpose else {
            throw EnvelopePortError.unsupportedFormat
        }
        guard let key = canonicalBase64(object[keyMember]), keyBytes.contains(key.count),
              let nonce = canonicalBase64(object["nonce"]), nonce.count == nonceByteCount,
              let sealed = canonicalBase64(object["ciphertext"]), ciphertextBytes.contains(sealed.count) else {
            throw EnvelopePortError.malformedRecord
        }
        return Fields(key: key, nonce: nonce, ciphertextAndTag: sealed)
    }

    /// Writes sorted keys, no whitespace, `/` escaped as `\/`.
    static func encode(scheme: String, keyMember: String, fields: Fields) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "ciphertext": fields.ciphertextAndTag.base64EncodedString(),
            keyMember: fields.key.base64EncodedString(),
            "format": format,
            "nonce": fields.nonce.base64EncodedString(),
            "purpose": purpose,
            "scheme": scheme,
        ], options: [.sortedKeys])
    }
}

/// The `p256_v2` envelope that `p256_v1` installations hold. Read only: no
/// current writer makes a p256_v1 installation.
struct P256DkEnvelope: Equatable {
    enum Version: Equatable {
        case auxV2
    }

    static let scheme = "p256_v2"
    static let keyMember = "ephemeral_public_key"

    let version: Version
    let ephemeralPublicKey: Data
    let nonce: Data
    let ciphertextAndTag: Data

    init(version: Version, ephemeralPublicKey: Data, nonce: Data, ciphertextAndTag: Data) throws {
        guard ephemeralPublicKey.count == 65, ephemeralPublicKey.first == 4,
              nonce.count == DkEnvelopeCodec.nonceByteCount,
              (16...4_096).contains(ciphertextAndTag.count) else {
            throw EnvelopePortError.malformedRecord
        }
        self.version = version
        self.ephemeralPublicKey = ephemeralPublicKey
        self.nonce = nonce
        self.ciphertextAndTag = ciphertextAndTag
    }

    init(json: Data) throws {
        let fields = try DkEnvelopeCodec.decode(json, scheme: Self.scheme, keyMember: Self.keyMember,
                                                keyBytes: 65...65, ciphertextBytes: 16...4_096)
        try self.init(version: .auxV2, ephemeralPublicKey: fields.key, nonce: fields.nonce,
                      ciphertextAndTag: fields.ciphertextAndTag)
    }

    func auxJson() throws -> Data {
        try DkEnvelopeCodec.encode(scheme: Self.scheme, keyMember: Self.keyMember,
            fields: .init(key: ephemeralPublicKey, nonce: nonce, ciphertextAndTag: ciphertextAndTag))
    }
}
