import CryptoKit
import Foundation

/// The encrypted half of an Aux Link session. Each direction has its own key and a counter that
/// starts at 0; the counter is the nonce and never travels, so replayed, dropped or reordered
/// frames fail to open.
struct LinkSecureSession: Sendable {
    static let tagLength = 16

    let sendKey: SymmetricKey
    let receiveKey: SymmetricKey
    private(set) var sendCounter: UInt64 = 0
    private(set) var receiveCounter: UInt64 = 0

    init(sendKey: SymmetricKey, receiveKey: SymmetricKey) {
        self.sendKey = sendKey
        self.receiveKey = receiveKey
    }

    /// 4 zero bytes, then the counter as a big-endian `UInt64`.
    static func nonce(for counter: UInt64) -> ChaChaPoly.Nonce {
        var bytes = Data(count: 4)
        withUnsafeBytes(of: counter.bigEndian) { bytes.append(contentsOf: $0) }
        return try! ChaChaPoly.Nonce(data: bytes)
    }

    mutating func seal(_ plaintext: Data) throws -> Data {
        guard sendCounter < .max else { throw LinkProtocolError.counterExhausted }
        let box = try ChaChaPoly.seal(plaintext, using: sendKey, nonce: Self.nonce(for: sendCounter))
        sendCounter += 1
        var frame = Data(box.ciphertext)
        frame.append(box.tag)
        return frame
    }

    mutating func open(_ frame: Data) throws -> Data {
        guard frame.count >= Self.tagLength else { throw LinkProtocolError.frameTooShort }
        guard receiveCounter < .max else { throw LinkProtocolError.counterExhausted }
        let plaintext: Data
        do {
            let box = try ChaChaPoly.SealedBox(
                nonce: Self.nonce(for: receiveCounter),
                ciphertext: frame.prefix(frame.count - Self.tagLength),
                tag: frame.suffix(Self.tagLength)
            )
            plaintext = try ChaChaPoly.open(box, using: receiveKey)
        } catch {
            throw LinkProtocolError.decryptionFailed
        }
        receiveCounter += 1
        return plaintext
    }
}
