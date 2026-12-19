import CryptoKit
import Foundation

/// A pairing invitation scanned from the QR code Aux shows on the Mac:
/// `auxlink://pair?v=1&id=…&name=…&pk=…&s=…&h=host1,host2&p=21530`
public struct PairingInvitation: Codable, Sendable, Hashable {
    public var version: Int
    public var macID: String
    public var macName: String
    /// The Mac's static P-256 key-agreement public key, X9.63 (65 bytes).
    public var macPublicKey: Data
    /// One-time 32-byte pairing secret.
    public var secret: Data
    /// LAN addresses, `.local` names and Tailscale names or 100.x addresses, in preference order.
    public var hosts: [String]
    public var port: UInt16

    public static let defaultPort: UInt16 = 21530

    public init(version: Int = 1, macID: String, macName: String, macPublicKey: Data, secret: Data, hosts: [String], port: UInt16) {
        self.version = version
        self.macID = macID
        self.macName = macName
        self.macPublicKey = macPublicKey
        self.secret = secret
        self.hosts = hosts
        self.port = port
    }

    public init(url: URL) throws {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "auxlink",
              components.host?.lowercased() == "pair" else {
            throw LinkError.invalidInvitation("It isn't an auxlink://pair link.")
        }
        var query: [String: String] = [:]
        for item in components.queryItems ?? [] where query[item.name] == nil {
            query[item.name] = item.value ?? ""
        }
        func field(_ name: String) -> String? {
            query[name].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
        }

        guard let versionText = field("v"), let version = Int(versionText) else {
            throw LinkError.invalidInvitation("It doesn't say which version of Aux Link it uses.")
        }
        guard version == LinkProtocol.version else { throw LinkError.unsupportedVersion(version) }
        guard let macID = field("id") else {
            throw LinkError.invalidInvitation("It doesn't say which Mac it came from.")
        }
        guard let macName = field("name") else {
            throw LinkError.invalidInvitation("It's missing the Mac's name.")
        }
        guard let keyText = field("pk"), let key = Data(base64URLEncoded: keyText) else {
            throw LinkError.invalidInvitation("It's missing the Mac's key.")
        }
        guard key.count == 65, (try? P256.KeyAgreement.PublicKey(x963Representation: key)) != nil else {
            throw LinkError.invalidInvitation("The Mac's key is damaged.")
        }
        guard let secretText = field("s"), let secret = Data(base64URLEncoded: secretText), secret.count == 32 else {
            throw LinkError.invalidInvitation("The pairing secret is missing or damaged.")
        }
        let hosts = (field("h") ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard !hosts.isEmpty else {
            throw LinkError.invalidInvitation("It has no addresses for your Mac.")
        }
        var port = Self.defaultPort
        if let portText = field("p") {
            guard let value = UInt16(portText), value > 0 else {
                throw LinkError.invalidInvitation("The port \(portText) isn't valid.")
            }
            port = value
        }
        self.init(version: version, macID: macID, macName: macName, macPublicKey: key, secret: secret, hosts: hosts, port: port)
    }

    public var url: URL {
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        func encode(_ value: String) -> String {
            value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
        }
        let query = [
            ("v", encode(String(version))),
            ("id", encode(macID)),
            ("name", encode(macName)),
            ("pk", macPublicKey.base64URLEncodedString),
            ("s", secret.base64URLEncodedString),
            ("h", hosts.map(encode).joined(separator: ",")),
            ("p", String(port)),
        ]
        .map { "\($0)=\($1)" }
        .joined(separator: "&")
        return URL(string: "auxlink://pair?\(query)")!
    }
}
