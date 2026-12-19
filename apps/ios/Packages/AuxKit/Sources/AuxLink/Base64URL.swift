import CryptoKit
import Foundation

extension Data {
    /// Accepts base64url or standard base64, with or without padding.
    init?(base64URLEncoded string: String) {
        var text = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while text.hasSuffix("=") { text.removeLast() }
        switch text.count % 4 {
        case 1: return nil
        case 2: text += "=="
        case 3: text += "="
        default: break
        }
        self.init(base64Encoded: text)
    }

    var base64URLEncodedString: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func random(count: Int) -> Data {
        SymmetricKey(size: .init(bitCount: count * 8)).withUnsafeBytes { Data($0) }
    }
}
