import Foundation

enum LinkProtocol {
    static let version = 1
    static let serviceType = "_aux-link._tcp"
}

public struct PairedMac: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var macPublicKey: Data
    public var hosts: [String]
    public var port: UInt16
    public var pairedAt: Date
    public var lastSeenAt: Date?

    public init(id: String, name: String, macPublicKey: Data, hosts: [String], port: UInt16, pairedAt: Date, lastSeenAt: Date? = nil) {
        self.id = id
        self.name = name
        self.macPublicKey = macPublicKey
        self.hosts = hosts
        self.port = port
        self.pairedAt = pairedAt
        self.lastSeenAt = lastSeenAt
    }
}

/// What the connected Mac said about itself when the session opened.
public struct LinkMacInfo: Sendable, Hashable {
    public var name: String
    public var appVersion: String
    /// Feature areas the Mac serves, such as `state`, `tabs`, `pins`, `favicons` and `agent`.
    public var capabilities: Set<String>

    public init(name: String, appVersion: String, capabilities: Set<String>) {
        self.name = name
        self.appVersion = appVersion
        self.capabilities = capabilities
    }
}

public enum LinkError: Error, Sendable, Equatable, LocalizedError {
    case invalidInvitation(String)
    case unsupportedVersion(Int)
    case notPaired
    case notConnected
    case handshakeFailed(String)
    case rejected(String)
    case remote(code: String, message: String)
    case timedOut

    public var errorDescription: String? {
        switch self {
        case .invalidInvitation(let why): "That isn't an Aux pairing code. \(why)"
        case .unsupportedVersion(let v): "This Mac speaks Aux Link v\(v). Update Aux on your phone or Mac."
        case .notPaired: "Pair with Aux on your Mac first."
        case .notConnected: "Your Mac isn't reachable right now."
        case .handshakeFailed(let why): "Couldn't open a secure connection. \(why)"
        case .rejected(let why): "Your Mac declined the connection. \(why)"
        case .remote(_, let message): message
        case .timedOut: "Your Mac didn't answer in time."
        }
    }
}

/// Wire-level failures. They close the connection and surface as `LinkError` to callers.
enum LinkProtocolError: Error, Equatable {
    case badFrameLength(Int)
    case frameTooShort
    case decryptionFailed
    case counterExhausted
    case closed
}
