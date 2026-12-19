import CryptoKit
import Foundation

/// Remote Control version 3: the version 2 hybrid handshake with both sides' committed ML-DSA-65 keys signing the exact
/// hellos, the two P-256 keys, the account and the Mac’s approval. See apps/daemon/src/remote/pq-transcript.ts.
enum RemotePqV3 {
    enum Error: Swift.Error, Equatable { case invalidField }

    /// Version 3's handshake frames carry a 3,309-byte signature or a 1,952-byte key; version 2 stays at 4,096 bytes.
    static let maxHandshakeFrame = 8192
    static let maxLegacyHandshakeFrame = 4096
    static let signatureBytes = 3309, publicKeyBytes = 1952
    private static let domain = Data("Aux remote identity v3\0".utf8)
    private static let largestJSONInteger: UInt64 = 9_007_199_254_740_991

    /// The exact ML-DSA-65 preimage each side signs: domain, role (client 1, host 2), both hellos as sent, both old P-256
    /// keys, the account, the Mac's exact approval scope and its generation.
    static func identityMessage(client: Bool, clientHello: Data, hostHello: Data, clientP256: Data, hostP256: Data,
                                accountID: UInt64, scope: String, generation: UInt64) throws -> Data {
        let scopeBytes = Data(scope.utf8)
        guard !scopeBytes.isEmpty, accountID <= largestJSONInteger, generation > 0, generation <= largestJSONInteger,
              [clientP256, hostP256].allSatisfy({ $0.count == 65 && (try? P256.KeyAgreement.PublicKey(x963Representation: $0)) != nil })
        else { throw Error.invalidField }
        var data = domain
        data.append(client ? 1 : 2)
        try sized(clientHello, to: &data)
        try sized(hostHello, to: &data)
        data.append(clientP256)
        data.append(hostP256)
        integer(accountID, to: &data)
        try sized(scopeBytes, to: &data)
        integer(generation, to: &data)
        return data
    }

    private static func sized(_ value: Data, to data: inout Data) throws {
        guard let count = UInt32(exactly: value.count) else { throw Error.invalidField }
        data.append(contentsOf: withUnsafeBytes(of: count.bigEndian, Array.init))
        data.append(value)
    }

    private static func integer(_ value: UInt64, to data: inout Data) {
        data.append(contentsOf: withUnsafeBytes(of: value.bigEndian, Array.init))
    }
}

/// The compact JSON of a version 3 handshake frame. Every value is an unescaped base64url-alphabet string or a
/// non-negative integer, so the bytes read are exactly what the Mac's `JSON.stringify` of them would give: a frame with
/// whitespace, escapes, duplicate keys or anything else is not one.
enum RemoteFlatJSON {
    enum Value: Equatable {
        case string(String), int(UInt64)
    }

    static func encode(_ fields: [(String, Value)]) -> Data {
        var text = "{"
        for (index, (key, value)) in fields.enumerated() {
            if index > 0 { text += "," }
            text += "\"\(key)\":"
            switch value {
            case .string(let string): text += "\"\(string)\""
            case .int(let number): text += String(number)
            }
        }
        return Data((text + "}").utf8)
    }

    static func decode(_ data: Data, maxBytes: Int = RemotePqV3.maxHandshakeFrame) -> [String: Value]? {
        guard data.count <= maxBytes else { return nil }
        let bytes = Array(data)
        var index = 0, fields: [String: Value] = [:]
        func take(_ byte: UInt8) -> Bool {
            guard index < bytes.count, bytes[index] == byte else { return false }
            index += 1
            return true
        }
        func token() -> String? {
            let start = index
            while index < bytes.count, bytes[index] != 0x22 {
                let byte = bytes[index]
                guard (0x30...0x39).contains(byte) || (0x41...0x5a).contains(byte) || (0x61...0x7a).contains(byte)
                        || byte == 0x2d || byte == 0x5f else { return nil }
                index += 1
            }
            guard take(0x22) else { return nil }
            return String(decoding: bytes[start..<(index - 1)], as: UTF8.self)
        }
        guard take(0x7b) else { return nil }
        repeat {
            guard take(0x22), let key = token(), !key.isEmpty, fields[key] == nil, take(0x3a) else { return nil }
            if take(0x22) {
                guard let value = token() else { return nil }
                fields[key] = .string(value)
            } else {
                let start = index
                while index < bytes.count, (0x30...0x39).contains(bytes[index]) { index += 1 }
                let digits = bytes[start..<index]
                guard !digits.isEmpty, digits.count <= 16, digits.first != 0x30 || digits.count == 1,
                      let number = UInt64(String(decoding: digits, as: UTF8.self)) else { return nil }
                fields[key] = .int(number)
            }
        } while take(0x2c)
        guard take(0x7d), index == bytes.count else { return nil }
        return fields
    }
}

extension [String: RemoteFlatJSON.Value] {
    func string(_ key: String) -> String? {
        if case .string(let value)? = self[key] { return value }
        return nil
    }

    /// A field holding the one canonical unpadded base64url spelling of exactly `count` bytes.
    func bytes(_ key: String, count: Int) -> Data? {
        guard let text = string(key), let data = Data(base64URL: text), data.count == count, data.base64URL == text else { return nil }
        return data
    }
}
