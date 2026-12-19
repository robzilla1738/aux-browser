import CryptoKit
import Foundation

/// An image delivered in a reply, either as bytes or through this chat's paired files channel.
/// Only the Mac can turn an absolute file path into a downloadable artifact receipt.
public struct RemoteGeneratedImage: Sendable, Equatable, Codable, Identifiable {
    public static let byteLimit = 24 * 1024 * 1024
    private static let types = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "webp": "image/webp", "gif": "image/gif", "heic": "image/heic",
    ]

    public let path: String
    public let mimeType: String
    public let inlineData: Data?
    public let expectedBytes: Int?
    /// Attachment metadata has no byte count. The files channel applies its normal limit instead.
    public var bytes: Int { expectedBytes ?? RemoteControl.fileCap }
    public var id: String { path }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.string,
              path.wholeMatch(of: #/artifacts\/[a-z0-9]+(-[a-z0-9]+)*-image-[0-9a-f]{16}\.(png|jpg|webp|gif)/#) != nil,
              let mimeType = json["mimeType"]?.string, let count = json["bytes"]?.double, let bytes = Int(exactly: count),
              (1...Self.byteLimit).contains(bytes), Self.types[(path as NSString).pathExtension] == mimeType else { return nil }
        self.path = path
        self.mimeType = mimeType
        expectedBytes = bytes
        inlineData = nil
    }

    init?(attachment: String, mimeType: String? = nil) {
        // Match the Mac's attachmentName grammar, including spaces and parentheses.
        let path = attachment.hasPrefix("./") ? String(attachment.dropFirst(2)) : attachment
        guard path.wholeMatch(of: #/attachments\/[A-Za-z0-9._() -]+/#) != nil,
              let type = Self.types[(path as NSString).pathExtension.lowercased()],
              mimeType == nil || mimeType == type || mimeType == "application/octet-stream" else { return nil }
        self.path = path
        self.mimeType = type
        expectedBytes = nil
        inlineData = nil
    }

    init?(inline: String, type: String) {
        guard let ext = Self.types.first(where: { $0.value == type })?.key,
              inline.utf8.count <= (Self.byteLimit + 2) / 3 * 4,
              let data = Data(base64Encoded: inline), !data.isEmpty, data.count <= Self.byteLimit else { return nil }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        path = "inline-\(digest).\(type == "image/jpeg" ? "jpg" : ext)"
        mimeType = type
        inlineData = data
        expectedBytes = data.count
    }

    static func content(_ block: JSONValue) -> Self? {
        guard block["type"]?.string == "image" else { return nil }
        if let path = block["path"]?.string {
            return Self(json: block) ?? Self(attachment: path, mimeType: block["mimeType"]?.text)
        }
        let source = block["source"] ?? block
        guard let data = source["data"]?.string,
              let type = source["media_type"]?.text ?? source["mimeType"]?.text else { return nil }
        return Self(inline: data, type: type)
    }

    static func markdown(_ text: String) -> [Self] {
        guard text.contains("attachments/") || text.contains("data:image/"),
              let markdown = try? AttributedString(markdown: text) else { return [] }
        return markdown.runs.compactMap { run in
            if let url = run.imageURL, url.scheme == "data" {
                let fields = url.absoluteString.dropFirst(5).split(separator: ",", maxSplits: 1)
                guard fields.count == 2, fields[0].hasSuffix(";base64") else { return nil }
                return Self(inline: String(fields[1]), type: String(fields[0].dropLast(7)))
            }
            if let url = run.imageURL ?? run.link, url.scheme == nil, url.host == nil,
               let path = url.relativeString.removingPercentEncoding {
                return Self(attachment: path)
            }
            if run.inlinePresentationIntent?.contains(.code) == true {
                return Self(attachment: String(markdown[run.range].characters))
            }
            return nil
        }
    }
}
