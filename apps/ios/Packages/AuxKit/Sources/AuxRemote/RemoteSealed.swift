import CryptoKit
import Foundation
import Network
import Security
import Synchronization

public struct RemotePairingInvitation: Sendable, Equatable {
    public let hostID: String
    public let hostName: String
    public let accountID: Int
    /// The relay's id for the Mac (`rh`). A Mac that can offer only a pairing with itself (signed out of Aux, or off the
    /// relay) leaves it out, and the phone pairs with that Mac alone, on its own network.
    public let relayHostID: String?
    public let publicKey: Data
    public let secret: Data
    public let addresses: [String]
    public let port: UInt16
    /// The Mac's Aux account email (`e`), on Macs after 658. With it, a signed-out phone signs in and pairs with one Allow.
    public let email: String?
    /// Optional Tailscale Serve HTTPS URL (`ts`) when the Mac has Tailscale Serve enabled.
    public let tailscaleServeURL: URL?

    public init(url: URL) throws {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "auxremote", parts.host == "pair" else { throw RemoteSealError.invalidInvitation }
        let fields = Dictionary((parts.queryItems ?? []).compactMap { item in item.value.map { (item.name, $0) } }, uniquingKeysWith: { first, _ in first })
        guard fields["v"] == "2", let hostID = fields["id"], !hostID.isEmpty,
              let hostName = fields["name"], !hostName.isEmpty,
              let accountID = fields["account"].flatMap(Int.init), accountID >= 0,
              let key = fields["pk"].flatMap(Data.init(base64URL:)), key.count == 65,
              (try? P256.KeyAgreement.PublicKey(x963Representation: key)) != nil,
              let secret = fields["s"].flatMap(Data.init(base64URL:)), secret.count == 32,
              let port = fields["p"].flatMap(UInt16.init), port > 0 else { throw RemoteSealError.invalidInvitation }
        // `h` is the Mac's private addresses. A Mac with none leaves it out, and the pairing goes through the relay (`rh`) or Tailscale Serve (`ts`).
        let addresses = (fields["h"] ?? "").split(separator: ",").map(String.init).filter { !$0.isEmpty }
        let relayHostID = fields["rh"].flatMap { $0.isEmpty ? nil : $0 }
        let tailscaleServeURL = fields["ts"].flatMap(RemoteLocalReach.validatedTailscaleServeURL)
        guard !addresses.isEmpty || tailscaleServeURL != nil || (fields["h"] == nil && relayHostID != nil) else { throw RemoteSealError.invalidInvitation }
        self.hostID = hostID
        self.hostName = hostName
        self.accountID = accountID
        self.relayHostID = relayHostID
        self.publicKey = key
        self.secret = secret
        self.addresses = addresses
        self.port = port
        email = fields["e"].map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.flatMap { $0.isEmpty ? nil : $0 }
        self.tailscaleServeURL = tailscaleServeURL
    }

    /// The Mac offers only a pairing with itself: no relay host, so no Aux account between them.
    public var isThisMacOnly: Bool { relayHostID == nil }
}

public enum RemoteSealError: Error, LocalizedError, Sendable, Equatable {
    case invalidInvitation, wrongHost, authentication, unavailable, revoked, malformed, keychain(OSStatus)
    /// A pre-authentication reject or repeated hang-up. A paused account can look identical to a lost pairing.
    case unconfirmedPairing
    /// A Mac this phone has had a hybrid (ML-KEM-768) session with answered with P-256 only.
    case downgraded

    public var errorDescription: String? {
        switch self {
        case .invalidInvitation: "This Aux pairing link is incomplete or damaged."
        case .wrongHost: "This pairing link belongs to another Mac."
        case .authentication: "The Mac could not prove its paired identity. Re-pair before continuing."
        case .unavailable: "The paired Mac is not reachable on your private network or Aux relay."
        case .unconfirmedPairing: "Couldn’t confirm this pairing. Check Aux on the Mac and try again."
        case .revoked: "This phone is no longer approved on the Mac. Pair it again."
        case .malformed: "The Mac sent an invalid private connection frame."
        case .keychain: "The phone could not save its private connection key."
        case .downgraded: "The Mac answered without the quantum-resistant key exchange it used before. Update Aux on the Mac, or pair again."
        }
    }
    var stopsFallback: Bool {
        switch self {
        case .authentication, .wrongHost, .revoked, .unconfirmedPairing, .malformed, .keychain, .downgraded: true
        case .invalidInvitation, .unavailable: false
        }
    }
}

/// A pairing that ended without the Mac's welcome, in words for the person.
public enum RemotePairingError: Error, LocalizedError, Sendable, Equatable {
    case ended, limited, timedOut, unreachable

    public var errorDescription: String? {
        switch self {
        case .ended: "The Mac ended the pairing. Its code may have expired or been used already, or the request wasn't allowed on the Mac. Show a new code on the Mac and try again."
        case .limited: "Aux's relay isn't taking another pairing for that Mac right now: one is already in progress, or there were too many in the last ten minutes. Wait a few minutes, show a new code on the Mac and try again."
        case .timedOut: "Nobody answered the pairing request on the Mac in time. Show a new code there and try again."
        case .unreachable: "Couldn't reach the Mac on this network or through Aux's relay. Keep Aux open on the Mac with Remote Control on and the pairing code showing, then try again."
        }
    }

    /// The relay's closes during a pairing (relay-hub.ts). `host disconnected` is the Mac ending it.
    init?(relayClose reason: String) {
        switch reason {
        case RemoteRelayClosed.hostDisconnected: self = .ended
        case "pairing limited": self = .limited
        case "pairing timed out": self = .timedOut
        default: return nil
        }
    }
}

/// The relay's close of a sealed channel, with the code and reason of its close frame.
struct RemoteRelayClosed: Error, Equatable {
    static let hostDisconnected = "host disconnected"
    /// The Mac holds no pairing for this phone (never paired, or removed there), as it says through the relay since 660.
    static let notPaired = "not paired"
    let code: Int
    let reason: String
}

public struct RemotePairedHost: Codable, Sendable, Equatable {
    public let hostID: String
    public let hostName: String
    /// The id the app knows this Mac by: the relay's host id for the account's pairing, `local:<hostID>` for a pairing
    /// with this Mac only, which has no relay host and whose id never goes to the relay.
    public let relayHostID: String
    public let accountID: Int
    public let publicKey: Data
    public private(set) var addresses: [String]
    public let port: UInt16
    /// `local` for a pairing with this Mac only, made without an Aux account: its hello says so, and its sessions go only
    /// over the Mac's own network. Nil for the account's pairing.
    public var scope: String? = nil
    /// True once a session with this Mac used the hybrid ML-KEM-768 exchange: from then on its P-256-only answer is refused
    /// (`RemoteSealError.downgraded`). Nil for a pairing that hasn't yet, and in every item saved before this existed.
    public var hybrid: Bool? = nil
    /// Optional Tailscale Serve HTTPS URL learned from the pairing link (`ts`) or `remoteControl.status` / `tailscaleStatus`.
    public var tailscaleServeURL: URL? = nil

    static let localScope = "local"
    public var isLocal: Bool { scope == Self.localScope }

    /// This pairing after a session that was hybrid or not; a pairing that was hybrid once stays so.
    func after(hybridSession: Bool) -> Self {
        var next = self
        if hybridSession { next.hybrid = true }
        return next
    }

    /// A status reply may replace dialing hints. Everything else, the pairing identity and its hybrid floor, is kept as is;
    /// the post-quantum binding lives in its own custody by Mac and pairing instance, which no copy of this record can change.
    func withStatusAddresses(_ status: JSONValue) -> Self? {
        var copy = self
        var changed = false
        if let entries = status["privateAddresses"]?.array, entries.count <= 32 {
            let next = entries.compactMap { $0.string }.filter(RemoteLocalReach.isPrivateAddress)
            if next.count == entries.count, Set(next) != Set(addresses) {
                copy.addresses = next.reduce(into: [String]()) { list, address in
                    if !list.contains(address) { list.append(address) }
                }
                changed = true
            }
        }
        let rawTS = status["tailscaleServeUrl"]?.text ?? status["tailscale"]?["serve"]?["url"]?.text
        if let rawTS, let parsedTS = RemoteLocalReach.validatedTailscaleServeURL(rawTS), parsedTS != tailscaleServeURL {
            copy.tailscaleServeURL = parsedTS
            changed = true
        }
        return changed ? copy : nil
    }

    func withTailscaleServeURL(_ url: URL) -> Self? {
        guard url != tailscaleServeURL else { return nil }
        var copy = self
        copy.tailscaleServeURL = url
        return copy
    }
}

private struct RemotePhoneIdentity: Codable, Sendable {
    let id: String
    let privateKey: Data
}

/// Separate, device-only Keychain items. Existing Remote Control sign-in and developer Aux Link items are untouched.
public struct RemotePairStore: Sendable {
    public let service: String
    public init(service: String = "com.withaux.dev.remote.sealed") { self.service = service }
    /// The post-quantum identity, pairing instances and bindings, in a service of their own beside these items.
    var pq: RemotePqPhoneCustody { RemotePqPhoneCustody(store: RemotePqKeychainItems(service: service + ".pq")) }

    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }
    func read(_ account: String) throws -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw RemoteSealError.keychain(status) }
        return data
    }
    func write(_ data: Data, account: String) throws {
        let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(query(account).merging(attributes) { $1 } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw RemoteSealError.keychain(status) }
    }
    fileprivate func identity() throws -> (id: String, key: P256.KeyAgreement.PrivateKey) {
        if let data = try read("phone-identity-v2") {
            let saved = try JSONDecoder().decode(RemotePhoneIdentity.self, from: data)
            return (saved.id, try P256.KeyAgreement.PrivateKey(rawRepresentation: saved.privateKey))
        }
        let fresh = P256.KeyAgreement.PrivateKey()
        let id = UUID().uuidString.lowercased()
        try write(JSONEncoder().encode(RemotePhoneIdentity(id: id, privateKey: fresh.rawRepresentation)), account: "phone-identity-v2")
        return (id, fresh)
    }
    /// An account pairing is kept under its relay host id, one with this Mac only under its own key beside it.
    private static let localItem = "host-local-"
    private static func item(_ id: String) -> String {
        RemoteControl.isLocalHost(id) ? localItem + id.dropFirst(RemoteControl.localPrefix.count) : "host-v2-\(id)"
    }
    /// The pairing for an id the app knows a Mac by. Each kind answers only to its own kind of id.
    public func pairedHost(_ id: String) throws -> RemotePairedHost? {
        guard let host = try read(Self.item(id)).map({ try JSONDecoder().decode(RemotePairedHost.self, from: $0) }) else { return nil }
        return host.isLocal == RemoteControl.isLocalHost(id) ? host : nil
    }
    public func save(_ host: RemotePairedHost) throws {
        try write(JSONEncoder().encode(host), account: Self.item(host.relayHostID))
    }
    /// Every Mac this phone paired with on its own, without an Aux account.
    public func localHosts() throws -> [RemotePairedHost] {
        // The names first, then each item: a search for every item's data at once isn't allowed everywhere.
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitAll]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let items = result as? [[String: Any]] else { throw RemoteSealError.keychain(status) }
        return try items.compactMap { item in
            guard let name = item[kSecAttrAccount as String] as? String, name.hasPrefix(Self.localItem),
                  let data = try read(name), let host = try? JSONDecoder().decode(RemotePairedHost.self, from: data), host.isLocal else { return nil }
            return host
        }.sorted { $0.hostName.localizedStandardCompare($1.hostName) == .orderedAscending }
    }
    /// Forgets the pairing for an id: this phone no longer reaches that Mac until it pairs again.
    public func forget(_ id: String) throws {
        let status = SecItemDelete(query(Self.item(id)) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw RemoteSealError.keychain(status) }
    }
}

/// The sealed pairing request (version 1) a sign-in carries when this phone scanned the Mac's pairing code. Only that Mac can
/// open it, with the code's secret; its Allow answers the sign-in with `k` and admits this phone's pairing identity.
struct RemotePairingSignIn: Equatable {
    struct Payload: Codable, Equatable {
        var v = 1
        let k: String
        let deviceId: String
        let phonePub: String
        let name: String
    }

    let sealed: String
    /// base64url(SHA-256(k)): what the cloud checks the Mac's proof against.
    let proofHash: String

    static let aad = Data("aux-pairing-sign-in v1".utf8)

    static func key(secret: Data, hostID: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: secret), salt: Data("aux-pairing-sign-in".utf8),
                               info: Data(hostID.utf8), outputByteCount: 32)
    }

    init(invitation: RemotePairingInvitation, deviceID: String, phonePub: Data, name: String,
         k: Data = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }, nonce: AES.GCM.Nonce = AES.GCM.Nonce()) throws {
        let payload = Payload(k: k.base64URL, deviceId: deviceID, phonePub: phonePub.base64URL, name: name)
        let box = try AES.GCM.seal(JSONEncoder().encode(payload), using: Self.key(secret: invitation.secret, hostID: invitation.hostID),
                                   nonce: nonce, authenticating: Self.aad)
        // A 12-byte nonce always has a combined form: nonce ‖ ciphertext ‖ tag.
        sealed = box.combined!.base64URL
        proofHash = Data(SHA256.hash(data: k)).base64URL
    }

    var json: JSONValue { ["sealed": .string(sealed), "proofHash": .string(proofHash)] }
}

/// The `k` this phone made for each invitation it scanned, so a second scan of the same code repeats the first request
/// exactly. Kept in memory only, for the last few invitations: a code is one-time and short-lived.
final class PairingProofs: @unchecked Sendable {
    static let shared = PairingProofs()
    private let lock = NSLock()
    private var proofs: [(invitation: Data, k: Data)] = []

    func k(for invitation: RemotePairingInvitation) -> Data {
        let id = Data(SHA256.hash(data: Data(invitation.hostID.utf8) + invitation.secret))
        lock.lock(); defer { lock.unlock() }
        if let kept = proofs.first(where: { $0.invitation == id }) { return kept.k }
        let k = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        proofs = Array((proofs + [(id, k)]).suffix(8))
        return k
    }
}

extension Data {
    init?(base64URL text: String) {
        let normalized = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        self.init(base64Encoded: normalized + String(repeating: "=", count: (4 - normalized.count % 4) % 4))
    }
    var base64URL: String { base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") }
}

/// Whole handshake and sealed frames, either way. The private network and the relay carry the same bytes.
protocol RemoteWire: Sendable {
    func send(_ data: Data) async throws
    func receive() async throws -> Data
    func close()
}

final class RemoteTCP: RemoteWire, @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "aux.remote.private")
    private let buffer = Mutex(Data())
    /// Whether this dials the Mac's tailnet address rather than one on the network both share.
    let tailnet: Bool

    convenience init(host: String, port: UInt16) {
        self.init(endpoint: .hostPort(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port)!), tailnet: RemoteLocalReach.isTailnet(host))
    }
    init(endpoint: NWEndpoint, tailnet: Bool = false) {
        self.tailnet = tailnet
        let options = NWProtocolTCP.Options()
        options.noDelay = true
        // A Mac that sleeps or leaves the network sends nothing, not even a close; keepalive probes find out in about 30 s.
        options.enableKeepalive = true
        options.keepaliveIdle = 15
        options.keepaliveInterval = 5
        options.keepaliveCount = 3
        connection = NWConnection(to: endpoint, using: NWParameters(tls: nil, tcp: options))
    }
    enum StartState {
        case pending, ready, failed(any Error)

        static func of(_ state: NWConnection.State) -> Self {
            switch state {
            case .ready: .ready
            case .waiting: .pending
            case .failed(let error): .failed(error)
            case .cancelled: .failed(RemoteSealError.unavailable)
            default: .pending
            }
        }
    }

    func start(timeout: TimeInterval = 1.5) async throws {
        try Task.checkCancellation()
        let gate = Mutex(false)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let finish: @Sendable (Error?) -> Void = { error in
                    let first = gate.withLock { claimed in defer { claimed = true }; return !claimed }
                    guard first else { return }
                    self.connection.stateUpdateHandler = nil
                    if let error {
                        self.connection.cancel()
                        continuation.resume(throwing: error)
                    } else {
                        continuation.resume()
                    }
                }
                connection.stateUpdateHandler = { state in
                    switch Self.StartState.of(state) {
                    case .ready: finish(nil)
                    case .failed(let error): finish(error)
                    case .pending: break
                    }
                }
                connection.start(queue: queue)
                queue.asyncAfter(deadline: .now() + timeout) { finish(RemoteSealError.unavailable) }
            }
        } onCancel: {
            connection.cancel()
        }
    }
    private func chunk() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, _, error in
                if let data, !data.isEmpty { continuation.resume(returning: data) }
                else { continuation.resume(throwing: error ?? RemoteSealError.unavailable) }
            }
        }
    }
    func receive() async throws -> Data {
        while true {
            let frame: Data? = buffer.withLock { bytes in
                guard bytes.count >= 4 else { return nil }
                let length = bytes.prefix(4).reduce(0) { ($0 << 8) | Int($1) }
                guard length > 0 && length <= 8 * 1024 * 1024 else { return Data() }
                guard bytes.count >= 4 + length else { return nil }
                let result = bytes.subdata(in: 4..<(4 + length))
                bytes.removeSubrange(0..<(4 + length))
                return result
            }
            if let frame {
                guard !frame.isEmpty else { throw RemoteSealError.malformed }
                return frame
            }
            let more = try await chunk()
            buffer.withLock { $0.append(more) }
        }
    }
    func send(_ data: Data) async throws {
        guard !data.isEmpty, data.count <= 8 * 1024 * 1024 else { throw RemoteSealError.malformed }
        var length = UInt32(data.count).bigEndian
        var framed = withUnsafeBytes(of: &length) { Data($0) }
        framed.append(data)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: framed, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }
    func close() { connection.cancel() }
}

final class RemoteRelayWire: RemoteWire {
    private let socket: RemoteRelaySocket
    /// Through `channel`, the upgrade is sealed in Aux's post-quantum service channel.
    init(request: URLRequest, session: URLSession, channel: RemoteServiceChannel?) {
        socket = RemoteRelaySocket(request: request, session: session, channel: channel, maximumMessageSize: 8 * 1024 * 1024)
    }
    func send(_ data: Data) async throws {
        do { try await socket.task().send(.string(String(decoding: data, as: UTF8.self))) } catch { throw closed ?? error }
    }
    func receive() async throws -> Data {
        do {
            switch try await socket.task().receive() {
            case .string(let text): return Data(text.utf8)
            case .data(let bytes): return bytes
            @unknown default: throw RemoteSealError.malformed
            }
        } catch let error as RemoteSealError {
            throw error
        } catch {
            throw closed ?? error
        }
    }
    func close() { socket.close() }
    /// Whether the relay passes a reattach hello: it says so in its answer to the upgrade. Waits for the socket to open.
    func takesReattach() async throws -> Bool {
        do { return try await socket.features().contains(RemoteReattach.feature) } catch { throw closed ?? error }
    }
    /// The relay's close frame, once it has sent one.
    private var closed: RemoteRelayClosed? {
        guard let task = socket.started, task.closeCode != .invalid, let reason = task.closeReason else { return nil }
        return RemoteRelayClosed(code: task.closeCode.rawValue, reason: String(decoding: reason, as: UTF8.self))
    }
}

/// Sealed v2/v3 wire carried over a Tailscale Serve HTTPS/WSS endpoint directly to the Mac (no cloud relay hop).
final class RemoteTailscaleServeWire: RemoteWire, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(url: URL, session: URLSession, timeout: TimeInterval = 4) {
        var request = URLRequest(url: Self.webSocketURL(for: url))
        request.timeoutInterval = timeout
        let ws = session.webSocketTask(with: request)
        ws.maximumMessageSize = 8 * 1024 * 1024
        self.task = ws
        ws.resume()
    }

    static func webSocketURL(for httpsURL: URL) -> URL {
        guard var components = URLComponents(url: httpsURL, resolvingAgainstBaseURL: false) else { return httpsURL }
        components.scheme = httpsURL.scheme?.lowercased() == "http" ? "ws" : "wss"
        if components.path.isEmpty || components.path == "/" {
            components.path = "/remote/sealed"
        }
        return components.url ?? httpsURL
    }

    func send(_ data: Data) async throws {
        try await task.send(.string(String(decoding: data, as: UTF8.self)))
    }

    func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): return Data(text.utf8)
        case .data(let bytes): return bytes
        @unknown default: throw RemoteSealError.malformed
        }
    }

    func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }
}

/// Which of a Mac's private addresses this phone could reach on its network path now. On cellular alone none can, so pairing
/// and resuming go straight to the relay instead of waiting out connections that can't open; a VPN interface reaches a
/// tailnet's 100.64/10 addresses. A path that doesn't say in time counts as Wi-Fi, as before.
struct RemoteLocalReach: Equatable, Sendable {
    var lan: Bool
    var tunnel: Bool

    static func current(timeout: TimeInterval = 0.5) async -> RemoteLocalReach {
        let monitor = NWPathMonitor()
        let (updates, update) = AsyncStream<RemoteLocalReach>.makeStream(bufferingPolicy: .bufferingOldest(1))
        monitor.pathUpdateHandler = { path in
            update.yield(RemoteLocalReach(lan: path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
                                             || path.availableInterfaces.contains { $0.type == .wifi || $0.type == .wiredEthernet },
                                         tunnel: path.availableInterfaces.contains { $0.type == .other }))
            update.finish()
        }
        monitor.start(queue: DispatchQueue(label: "aux.remote.reach"))
        let timer = Task {
            try? await Task.sleep(for: .seconds(timeout))
            guard !Task.isCancelled else { return }
            update.yield(RemoteLocalReach(lan: true, tunnel: true))
            update.finish()
        }
        defer { timer.cancel(); monitor.cancel() }
        var iterator = updates.makeAsyncIterator()
        return await iterator.next() ?? RemoteLocalReach(lan: false, tunnel: false)
    }

    func reachable(_ addresses: [String]) -> [String] {
        addresses.filter { lan || $0.hasPrefix("127.") || $0 == "::1" || tunnel && Self.isTailnet($0) }
    }

    /// Tailscale's 100.64/10, and its IPv6 range fd7a:115c:a1e0::/48.
    static func isTailnet(_ address: String) -> Bool {
        if let octets = canonicalIPv4(address) { return octets[0] == 100 && (64...127).contains(octets[1]) }
        guard let bytes = ipv6(address) else { return false }
        return Array(bytes.prefix(6)) == [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]
    }

    /// A private-network address a Mac can be dialed at: RFC 1918 and CGNAT IPv4, and IPv6 unique-local (fc00::/7)
    /// and link-local (fe80::/10, with or without its interface). The Mac listens on both.
    static func isPrivateAddress(_ address: String) -> Bool {
        if let octets = canonicalIPv4(address) {
            switch octets[0] {
            case 10: return true
            case 100: return (64...127).contains(octets[1])
            case 172: return (16...31).contains(octets[1])
            case 192: return octets[1] == 168
            default: return false
            }
        }
        guard let bytes = ipv6(address) else { return false }
        return bytes[0] & 0xfe == 0xfc || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80)
    }

    /// An IPv6 literal's bytes, its `%interface` zone allowed.
    private static func ipv6(_ address: String) -> [UInt8]? {
        let literal = address.split(separator: "%", maxSplits: 1).first.map(String.init) ?? address
        guard address.utf8.count <= 64, literal.contains(":"), let ip = IPv6Address(literal) else { return nil }
        return Array(ip.rawValue)
    }

    /// Validates a Tailscale Serve HTTPS URL (`https://<node>.ts.net[:port][/path]`, no credentials or fragment).
    static func validatedTailscaleServeURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 256,
              var components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              components.user == nil, components.password == nil, components.fragment == nil,
              let host = components.host?.lowercased(), !host.isEmpty,
              host.hasSuffix(".ts.net") || isTailnet(host) else { return nil }
        components.scheme = "https"
        components.host = host
        return components.url
    }

    private static func canonicalIPv4(_ address: String) -> [UInt8]? {
        guard address.utf8.count <= 15, let ip = IPv4Address(address), ip.debugDescription == address else { return nil }
        return Array(ip.rawValue)
    }
}

/// A failed LAN route stays cold while the sealed relay carries calls. A successful address is tried first.
struct RemoteDirectRouteState: Equatable {
    var preferred: String?
    var failures = 0
    var nextAttempt = Date.distantPast

    func candidates(_ addresses: [String]) -> [String] {
        guard let first = preferred.flatMap({ addresses.contains($0) ? $0 : nil }) ?? addresses.first else { return [] }
        let firstIsTailnet = RemoteLocalReach.isTailnet(first)
        // A Mac can have several LAN interfaces. Leave one attempt for its tailnet when both routes are available.
        let alternate = addresses.first { RemoteLocalReach.isTailnet($0) != firstIsTailnet }
            ?? addresses.first { $0 != first }
        return [first, alternate].compactMap { $0 }
    }
    func mayAttempt(at now: Date) -> Bool { now >= nextAttempt }
    mutating func reserveProbe(at now: Date) -> Bool {
        guard mayAttempt(at: now) else { return false }
        nextAttempt = now.addingTimeInterval(30)
        return true
    }
    mutating func failed(at now: Date) {
        failures = min(failures + 1, 5)
        nextAttempt = now.addingTimeInterval(min(300, 30 * Double(1 << (failures - 1))))
    }
    mutating func succeeded(address: String?, at now: Date) {
        preferred = address
        failures = 0
        nextAttempt = now
    }
}

/// Concurrent chats and events share discovery, never the stream socket it opened.
actor RemoteDirectProbe {
    enum Target: Equatable, Sendable { case address(String), tailscaleServe(URL), bonjour(NWEndpoint) }
    private var settled: Result<Target?, any Error>?
    private var waiting: [UUID: CheckedContinuation<Target?, any Error>] = [:]

    func result() async throws -> Target? {
        try Task.checkCancellation()
        if let settled { return try settled.get() }
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { waiting[id] = $0 }
        } onCancel: {
            Task { await self.cancel(id) }
        }
    }

    func finish(_ result: Result<Target?, any Error>) {
        guard settled == nil else { return }
        settled = result
        let waiters = waiting.values
        waiting.removeAll()
        for waiter in waiters { waiter.resume(with: result) }
    }

    private func cancel(_ id: UUID) { waiting.removeValue(forKey: id)?.resume(throwing: CancellationError()) }
}

private enum RemoteBonjour {
    /// Bonjour is only a candidate source. The pinned static key and host ID are still proven in the handshake.
    static func find(hostID: String, timeout: TimeInterval = 1.5) async -> NWEndpoint? {
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_aux-link._tcp", domain: nil), using: .tcp)
        let (updates, update) = AsyncStream<NWEndpoint>.makeStream(bufferingPolicy: .bufferingOldest(1))
        browser.browseResultsChangedHandler = { results, _ in
            for result in results {
                guard case .bonjour(let txt) = result.metadata, txt["id"] == hostID else { continue }
                update.yield(result.endpoint)
                update.finish()
                return
            }
        }
        browser.stateUpdateHandler = { state in
            switch state {
            case .failed, .waiting, .cancelled: update.finish()
            default: break
            }
        }
        browser.start(queue: DispatchQueue(label: "aux.remote.bonjour"))
        let timer = Task {
            try? await Task.sleep(for: .seconds(timeout))
            if !Task.isCancelled { update.finish() }
        }
        defer { timer.cancel(); browser.cancel() }
        var iterator = updates.makeAsyncIterator()
        return await iterator.next()
    }
}

/// ML-KEM-768 sizes (FIPS 203): the encapsulation key this phone's hello carries (`kemPub`) and the ciphertext the Mac's
/// hello answers with (`kemCt`).
enum RemoteKEM {
    static let publicKeyBytes = 1184, ciphertextBytes = 1088
}

/// The Mac's key schedule (apps/daemon/src/remote/sealed-session.ts `deriveHandshakeKeys`): HKDF-SHA256 over ECDH(ephemeral)
/// ‖ ECDH(static) ‖ ML-KEM secret (hybrid) ‖ invitation secret (pairing), salted with SHA-256 of both hellos' exact bytes. A
/// hybrid schedule has its own info label; the P-256-only one keeps the label every older Mac uses. Version 3
/// (pq-transcript.ts `deriveRemotePqSessionKeys`) takes the same three resume secrets under a label of its own.
struct RemoteSealedKeys {
    let clientToHost: SymmetricKey
    let hostToClient: SymmetricKey
    let confirmation: SymmetricKey
    let salt: Data

    /// Version 3's schedule: the ML-KEM secret is required, and a pairing secret never enters it.
    init(v3 ephemeral: some ContiguousBytes, identity: some ContiguousBytes, kem: SymmetricKey, client: Data, host: Data) {
        self.init(ephemeral: ephemeral, identity: identity, kem: kem, secret: nil, client: client, host: host,
                  info: "aux remote v3 hybrid keys")
    }

    init(ephemeral: SharedSecret, identity: SharedSecret, kem: SymmetricKey? = nil, secret: Data?, client: Data, host: Data) {
        self.init(ephemeral: ephemeral, identity: identity, kem: kem, secret: secret, client: client, host: host,
                  info: kem == nil ? "aux remote v2 keys" : "aux remote v2 hybrid keys")
    }

    private init(ephemeral: some ContiguousBytes, identity: some ContiguousBytes, kem: SymmetricKey?, secret: Data?, client: Data, host: Data,
                 info: String) {
        let salt = Data(SHA256.hash(data: client + host))
        // The input is joined in one buffer that is wiped once used (at most 128 bytes, so it never moves while it grows);
        // the secrets themselves stay in CryptoKit's types, which wipe their own storage.
        var material = Data(capacity: 128)
        ephemeral.withUnsafeBytes { material.append(contentsOf: $0) }
        identity.withUnsafeBytes { material.append(contentsOf: $0) }
        kem?.withUnsafeBytes { material.append(contentsOf: $0) }
        if let secret { material.append(secret) }
        let output = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: material), salt: salt,
                                            info: Data(info.utf8), outputByteCount: 96)
        material.resetBytes(in: material.startIndex..<material.endIndex)
        (clientToHost, hostToClient, confirmation) = output.withUnsafeBytes { bytes in
            (SymmetricKey(data: UnsafeRawBufferPointer(rebasing: bytes[0..<32])), SymmetricKey(data: UnsafeRawBufferPointer(rebasing: bytes[32..<64])),
             SymmetricKey(data: UnsafeRawBufferPointer(rebasing: bytes[64..<96])))
        }
        self.salt = salt
    }
    func proof(_ role: String) -> Data { Data(HMAC<SHA256>.authenticationCode(for: Data(role.utf8) + salt, using: confirmation)) }
    func verify(_ role: String, _ data: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(data, authenticating: Data(role.utf8) + salt, using: confirmation)
    }
}

struct RemoteWireHeader: Codable {
    let ch: String
    let id: String
    let dir: String
    let path: String
    let frame: String
}

func remoteSealedAAD(version: Int = 2, hostID: String, phoneID: String, accountID: Int, role: String,
                     ch: String, id: String, dir: String, path: String) throws -> Data {
    try JSONSerialization.data(withJSONObject: [version, hostID, phoneID, accountID, role, ch, id, dir, path], options: [.withoutEscapingSlashes])
}

actor RemoteSealedConnection {
    let wire: any RemoteWire
    let host: RemotePairedHost
    let phoneID: String
    nonisolated var protection: RemoteProtection {
        if wire is RemoteTCP { return .privateNetwork }
        if wire is RemoteTailscaleServeWire { return .tailscaleServe }
        return .sealedRelay
    }
    nonisolated var path: RemoteRoutePath {
        if let tcp = wire as? RemoteTCP { return tcp.tailnet ? .tailnet : .lan }
        if wire is RemoteTailscaleServeWire { return .tailnet }
        return .relay
    }
    /// Whether this session's keys include the ML-KEM-768 secret (a Mac that answered `kemCt`).
    nonisolated let hybrid: Bool
    /// 3 when both sides proved their committed ML-DSA-65 identities in the handshake, else 2.
    nonisolated let version: Int
    let sendKey: SymmetricKey
    let receiveKey: SymmetricKey
    /// A version 3 session's reattach ID and key (RemoteReattach.swift), derived before its confirmation key goes.
    nonisolated let reattachKey: RemoteReattach.Key?
    private var sent: UInt64
    private var received: UInt64
    /// Set once the session's counters were handed to a reattach (`retire`): nothing is sealed under them here again.
    private var retired = false
    /// Writes finish in the order their nonces were spent. An actor's methods can interleave after an `await`, so
    /// counting here alone is not enough on a duplex stream whose sends race one another.
    private var sending: Task<Void, any Error>?

    private init(wire: any RemoteWire, host: RemotePairedHost, phoneID: String, sendKey: SymmetricKey, receiveKey: SymmetricKey,
                 hybrid: Bool, version: Int, reattach: RemoteReattach.Key?, sent: UInt64, received: UInt64) {
        self.wire = wire; self.host = host; self.phoneID = phoneID; self.hybrid = hybrid; self.version = version
        self.sendKey = sendKey; self.receiveKey = receiveKey; reattachKey = reattach
        self.sent = sent; self.received = received
    }

    private init(wire: any RemoteWire, host: RemotePairedHost, phoneID: String, keys: RemoteSealedKeys, hybrid: Bool, version: Int,
                 reattach: RemoteReattach.Key? = nil) {
        self.init(wire: wire, host: host, phoneID: phoneID, sendKey: keys.clientToHost, receiveKey: keys.hostToClient, hybrid: hybrid,
                  version: version, reattach: reattach, sent: 0, received: 0)
    }

    /// Stops this session sealing anything more and closes its wire. A version 3 session comes back as a ticket for a
    /// reattach on another transport; the ticket holds the counters it reached, so nothing is ever sealed twice under one.
    func retire() -> RemoteReattachTicket? {
        guard !retired else { return nil }
        retired = true
        wire.close()
        guard let reattachKey, version == 3, sent < 1 << 53, received < 1 << 53 else { return nil }
        return RemoteReattachTicket(reattach: reattachKey, sendKey: sendKey, receiveKey: receiveKey, sent: sent, received: received,
                                    host: host, phoneID: phoneID, parkedAt: .now)
    }

    /// Continues `ticket`'s session on `wire` in one round trip: the reattach hello states the session's ID, a fresh nonce
    /// and both counters under its reattach key; the Mac's welcome, its nonce and counters under the same key and over the
    /// whole exchange. The hello spends the phone's next counter and the welcome the Mac's, so a replayed hello names a
    /// spent one. Anything else fails, and the caller makes a full version 3 handshake on a fresh transport.
    static func reattach(wire: any RemoteWire, ticket: RemoteReattachTicket, timeout: TimeInterval = RemoteReattach.timeout) async throws -> RemoteSealedConnection {
        try await deadlined(wire, timeout: timeout, helloWithin: nil) { _, _ in
            let host = ticket.host
            guard host.accountID >= 0, !ticket.expired else { throw RemoteSealError.authentication }
            let account = UInt64(host.accountID)
            let claim = RemoteReattach.Claim(sid: ticket.reattach.sid, nonce: Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64URL,
                                             sent: ticket.sent, received: ticket.received)
            let proof = RemoteReattach.proof(ticket.reattach.key, client: true, hostID: host.hostID, deviceID: ticket.phoneID,
                                             accountID: account, claim: claim)
            try await wire.send(RemoteFlatJSON.encode([("type", .string("hello")), ("v", .int(3)), ("mode", .string("reattach")),
                ("accountId", .int(account)), ("deviceId", .string(ticket.phoneID)), ("sid", .string(claim.sid)), ("nonce", .string(claim.nonce)),
                ("sent", .int(claim.sent)), ("received", .int(claim.received)), ("proof", .string(proof.base64URL))]))
            let reply = try await wire.receive()
            guard let welcome = RemoteFlatJSON.decode(reply), Set(welcome.keys) == ["type", "v", "mode", "hostId", "nonce", "sent", "received", "proof"],
                  welcome.string("type") == "welcome", welcome["v"] == .int(3), welcome.string("mode") == "reattach",
                  welcome.string("hostId") == host.hostID, let nonce = welcome.string("nonce"), welcome.bytes("nonce", count: 16) != nil,
                  case .int(let sent)? = welcome["sent"], case .int(let received)? = welcome["received"],
                  let hostProof = welcome.bytes("proof", count: 32),
                  received == claim.sent + 1, sent >= claim.received, sent < 1 << 53 else { throw RemoteSealError.authentication }
            let answer = RemoteReattach.Answer(nonce: nonce, sent: sent, received: received)
            guard HMAC<SHA256>.isValidAuthenticationCode(hostProof, authenticating: RemoteReattach.transcript(client: false, hostID: host.hostID,
                      deviceID: ticket.phoneID, accountID: account, claim: claim, answer: answer), using: ticket.reattach.key)
            else { throw RemoteSealError.authentication }
            return RemoteSealedConnection(wire: wire, host: host, phoneID: ticket.phoneID, sendKey: ticket.sendKey, receiveKey: ticket.receiveKey,
                                          hybrid: true, version: 3, reattach: ticket.reattach, sent: claim.sent + 1, received: sent + 1)
        }
    }

    /// Pairs: this phone's hello, the Mac's, this phone's proof, then the Mac's welcome, which comes only once the person
    /// allows it on the Mac. The welcome proves the approval, so this pairing gets its own post-quantum instance there, and
    /// the same session binds both ML-DSA-65 keys to it (`remoteControl.pqUpgrade`) under that one approval. The binding
    /// is best effort: a Mac that doesn't take it, or a session lost partway, leaves it to the first resume. The whole of
    /// it has `timeout`, and the Mac's hello `helloWithin` when that is shorter.
    static func open(wire: any RemoteWire, host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                     secret: Data, custody: RemotePqPhoneCustody, name: String,
                     timeout: TimeInterval = 5, helloWithin: TimeInterval? = nil) async throws -> RemoteSealedConnection {
        try await deadlined(wire, timeout: timeout, helloWithin: helloWithin) { helloArrived, expired in
            let (connection, confirmed) = try await handshake(wire: wire, host: host, identity: identity, secret: secret, name: name,
                                                              helloArrived: helloArrived, expired: expired)
            var answered = Data("Aux remote pairing instance v1\0".utf8)
            answered.append(contentsOf: Data(host.hostID.utf8) + secret + host.publicKey)
            try custody.approvedPairing(host: host, pairing: Data(SHA256.hash(data: answered)))
            if confirmed.upgradeOffered, let admission = try? RemotePqPhoneAdmission(host: host, phoneID: identity.id, phoneKey: identity.key,
                                                                               confirmed: confirmed, custody: custody) {
                try? await connection.upgrade(admission)
            }
            return connection
        }
    }

    /// Resumes a pairing. One whose post-quantum binding is committed resumes in version 3, both identities signing the
    /// exact handshake with their ML-DSA-65 keys; nothing else is accepted for it. Otherwise it resumes in version 2 and,
    /// when the Mac's hello says it takes the upgrade (or a binding is already pending), runs the signed upgrade
    /// (`remoteControl.pqUpgrade`) before any call. The session that commits it goes on serving calls; the next one is
    /// version 3. A Mac that doesn't offer it keeps serving version 2 while no binding exists, at no extra round trip.
    static func resume(wire: any RemoteWire, host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                       custody: RemotePqPhoneCustody, timeout: TimeInterval) async throws -> RemoteSealedConnection {
        try await deadlined(wire, timeout: timeout, helloWithin: nil) { _, _ in
            let binding = try custody.binding(host: host)
            if let binding, binding.phase == .committed {
                return try await v3(wire: wire, host: host, identity: identity, binding: binding.candidate,
                                    signer: custody.identity(deviceID: identity.id))
            }
            let (connection, confirmed) = try await handshake(wire: wire, host: host, identity: identity, secret: nil,
                                                              name: "Aux on this device", helloArrived: {}, expired: { false })
            guard connection.hybrid else {
                // A Mac from before ML-KEM can't take the upgrade, and a binding never goes back to it.
                if binding != nil { await connection.close(); throw RemoteSealError.downgraded }
                return connection
            }
            // A pending binding always goes on: it never takes ordinary version 2 calls.
            if binding == nil, !confirmed.upgradeOffered { return connection }
            do {
                let admission = try RemotePqPhoneAdmission(host: host, phoneID: identity.id, phoneKey: identity.key,
                                                           confirmed: confirmed, custody: custody)
                try await connection.upgrade(admission)
                return connection
            } catch {
                await connection.close()
                throw error
            }
        }
    }

    /// Runs `body` with the whole of it bounded by `timeout`, and the Mac's hello by `helloWithin` when that is shorter:
    /// either closes the wire, which fails what is waiting on it.
    private static func deadlined<T: Sendable>(_ wire: any RemoteWire, timeout: TimeInterval, helloWithin: TimeInterval?,
                                               _ body: (_ helloArrived: @Sendable () -> Void, _ expired: @Sendable () -> Bool) async throws -> T) async throws -> T {
        let expired = Mutex(false)
        let expire: @Sendable () -> Void = {
            expired.withLock { $0 = true }
            wire.close()
        }
        let deadline: @Sendable (TimeInterval) -> Task<Void, Never> = { seconds in
            Task {
                try? await Task.sleep(for: .seconds(seconds))
                guard !Task.isCancelled else { return }
                expire()
            }
        }
        let timeoutTask = deadline(timeout), helloTask = helloWithin.map(deadline)
        defer { timeoutTask.cancel(); helloTask?.cancel() }
        return try await body({ helloTask?.cancel() }, { expired.withLock { $0 } })
    }

    /// The version 2 handshake. With `secret` it pairs; without, it resumes a pairing.
    /// Every hello carries a one-time ML-KEM-768 key. A Mac that answers with its ciphertext makes the session hybrid; one
    /// from before ML-KEM answers without, which is taken unless this pairing was hybrid before (`host.hybrid`). Both hellos
    /// are hashed as sent and received, so a relay that strips either field only breaks the confirmation. The static P-256
    /// keys are what authenticates the Mac and this phone in version 2.
    private static func handshake(wire: any RemoteWire, host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                                  secret: Data?, name: String, helloArrived: @Sendable () -> Void, expired: @Sendable () -> Bool)
        async throws -> (connection: RemoteSealedConnection, confirmed: RemotePqPhoneAdmission.ConfirmedV2) {
        let ephemeral = P256.KeyAgreement.PrivateKey(), kem = try MLKEM768.PrivateKey()
        var fields: [String: Any] = ["type": "hello", "v": 2, "mode": secret == nil ? "resume" : "pair",
            "accountId": host.accountID, "deviceId": identity.id, "phoneName": Self.helloName(name),
            "phonePub": identity.key.publicKey.x963Representation.base64URL,
            "ephPub": ephemeral.publicKey.x963Representation.base64URL,
            "nonce": Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64URL,
            "kemPub": kem.publicKey.rawRepresentation.base64URL]
        // A pairing with this Mac only says so in pairing and in every resume: the Mac keeps it apart from the account's.
        if host.isLocal { fields["scope"] = RemotePairedHost.localScope }
        let hello = try JSONSerialization.data(withJSONObject: fields)
        try await wire.send(hello)
        let answer = try await wire.receive()
        helloArrived()
        // A Mac that holds no pairing for this phone says so on its own network (since 660) rather than only hanging up.
        if let refusal = try? JSONSerialization.jsonObject(with: answer) as? [String: Any], refusal["type"] as? String == "reject",
           refusal["reason"] as? String == RemoteRelayClosed.notPaired { throw RemoteSealError.unconfirmedPairing }
        guard answer.count <= RemotePqV3.maxLegacyHandshakeFrame,
              let response = try? JSONSerialization.jsonObject(with: answer) as? [String: Any],
              response["type"] as? String == "hello", response["v"] as? Int == 2,
              response["hostId"] as? String == host.hostID,
              response["deviceId"] as? String == identity.id,
              let ephText = response["ephPub"] as? String, let ephData = Data(base64URL: ephText),
              let hostEphemeral = try? P256.KeyAgreement.PublicKey(x963Representation: ephData),
              let nonceText = response["nonce"] as? String, Data(base64URL: nonceText)?.count == 16,
              let hostStatic = try? P256.KeyAgreement.PublicKey(x963Representation: host.publicKey) else { throw RemoteSealError.authentication }
        guard let ephemeralShared = try? ephemeral.sharedSecretFromKeyAgreement(with: hostEphemeral),
              let staticShared = try? identity.key.sharedSecretFromKeyAgreement(with: hostStatic) else {
            throw RemoteSealError.authentication
        }
        let kemShared: SymmetricKey?
        switch response["kemCt"] {
        case .none:
            guard host.hybrid != true else { throw RemoteSealError.downgraded }
            kemShared = nil
        case .some(let text as String):
            guard let ciphertext = Data(base64URL: text), ciphertext.count == RemoteKEM.ciphertextBytes, ciphertext.base64URL == text,
                  let shared = try? kem.decapsulate(ciphertext) else { throw RemoteSealError.authentication }
            kemShared = shared
        default: throw RemoteSealError.authentication
        }
        let keys = RemoteSealedKeys(ephemeral: ephemeralShared, identity: staticShared, kem: kemShared,
                                    secret: secret, client: hello, host: answer)
        try await wire.send(try JSONSerialization.data(withJSONObject: ["type": "auth", "proof": keys.proof("client").base64URL]))
        let welcome: Data
        do { welcome = try await wire.receive() } catch where secret != nil {
            // The proof has gone out, so the invitation is spent: however this ends, it is the answer to this pairing.
            throw (error as? RemoteRelayClosed).flatMap { RemotePairingError(relayClose: $0.reason) } ?? (expired() ? .timedOut : .ended)
        }
        guard welcome.count <= RemotePqV3.maxLegacyHandshakeFrame,
              let accepted = try? JSONSerialization.jsonObject(with: welcome) as? [String: Any],
              accepted["type"] as? String == "welcome", accepted["v"] as? Int == 2,
              accepted["hostId"] as? String == host.hostID,
              let proof = (accepted["proof"] as? String).flatMap(Data.init(base64URL:)), keys.verify("host", proof) else {
            throw RemoteSealError.authentication
        }
        let confirmed = RemotePqPhoneAdmission.ConfirmedV2(clientHello: hello, hostHello: answer, confirmationKey: keys.confirmation,
            hostProof: proof, hybrid: kemShared != nil,
            staticSharedHash: staticShared.withUnsafeBytes { Data(SHA256.hash(data: Data($0))) })
        return (RemoteSealedConnection(wire: wire, host: host, phoneID: identity.id, keys: keys, hybrid: kemShared != nil, version: 2), confirmed)
    }

    /// The version 3 resume (apps/remote-cli/pq-v3-client.mjs): the version 2 hybrid exchange in compact hellos that also
    /// carry both ML-DSA-65 keys, then each side signs both exact hellos, both old P-256 keys, the account and the Mac's
    /// approval. Every field must match the committed binding before anything is signed or trusted.
    static func v3(wire: any RemoteWire, host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                   binding: RemotePqPhoneCustody.Candidate, signer: MLDSA65.PrivateKey) async throws -> RemoteSealedConnection {
        let phonePublic = identity.key.publicKey.x963Representation
        guard host.accountID >= 0, binding.hostID == host.hostID, binding.deviceID == identity.id,
              binding.accountID == UInt64(host.accountID), binding.clientP256 == phonePublic, binding.hostP256 == host.publicKey,
              binding.clientMlDsa == signer.publicKey.rawRepresentation, binding.relayHostID == (host.isLocal ? nil : host.relayHostID),
              let hostStatic = try? P256.KeyAgreement.PublicKey(x963Representation: host.publicKey),
              let hostSigner = try? MLDSA65.PublicKey(rawRepresentation: binding.hostMlDsa) else { throw RemoteSealError.authentication }
        let ephemeral = P256.KeyAgreement.PrivateKey(), kem = try MLKEM768.PrivateKey()
        var fields: [(String, RemoteFlatJSON.Value)] = [("type", .string("hello")), ("v", .int(3)), ("mode", .string("resume")),
            ("accountId", .int(binding.accountID)), ("deviceId", .string(identity.id)), ("phonePub", .string(phonePublic.base64URL)),
            ("mlDsaPub", .string(binding.clientMlDsa.base64URL)), ("ephPub", .string(ephemeral.publicKey.x963Representation.base64URL)),
            ("nonce", .string(Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64URL)),
            ("kemPub", .string(kem.publicKey.rawRepresentation.base64URL))]
        if host.isLocal { fields.append(("scope", .string(RemotePairedHost.localScope))) }
        let hello = RemoteFlatJSON.encode(fields)
        try await wire.send(hello)
        let answer = try await wire.receive()
        if let refusal = try? JSONSerialization.jsonObject(with: answer) as? [String: Any], refusal["type"] as? String == "reject",
           refusal["reason"] as? String == RemoteRelayClosed.notPaired { throw RemoteSealError.unconfirmedPairing }
        guard let reply = RemoteFlatJSON.decode(answer),
              Set(reply.keys) == ["type", "v", "hostId", "deviceId", "ephPub", "nonce", "kemCt", "mlDsaPub"],
              reply.string("type") == "hello", reply["v"] == .int(3), reply.string("hostId") == host.hostID,
              reply.string("deviceId") == identity.id, reply.bytes("mlDsaPub", count: RemotePqV3.publicKeyBytes) == binding.hostMlDsa,
              reply.bytes("nonce", count: 16) != nil,
              let hostEphemeral = reply.bytes("ephPub", count: 65).flatMap({ try? P256.KeyAgreement.PublicKey(x963Representation: $0) }),
              let ciphertext = reply.bytes("kemCt", count: RemoteKEM.ciphertextBytes),
              let ephemeralShared = try? ephemeral.sharedSecretFromKeyAgreement(with: hostEphemeral),
              let staticShared = try? identity.key.sharedSecretFromKeyAgreement(with: hostStatic),
              let kemShared = try? kem.decapsulate(ciphertext) else { throw RemoteSealError.authentication }
        let keys = RemoteSealedKeys(v3: ephemeralShared, identity: staticShared, kem: kemShared, client: hello, host: answer)
        func message(client: Bool) throws -> Data {
            try RemotePqV3.identityMessage(client: client, clientHello: hello, hostHello: answer, clientP256: binding.clientP256,
                                           hostP256: binding.hostP256, accountID: binding.accountID, scope: binding.scope,
                                           generation: binding.generation)
        }
        let signature = try signer.signature(for: message(client: true))
        try await wire.send(RemoteFlatJSON.encode([("type", .string("auth")), ("v", .int(3)),
            ("proof", .string(keys.proof("client").base64URL)), ("signature", .string(signature.base64URL))]))
        let welcome = try await wire.receive()
        guard let accepted = RemoteFlatJSON.decode(welcome), Set(accepted.keys) == ["type", "v", "hostId", "proof", "signature"],
              accepted.string("type") == "welcome", accepted["v"] == .int(3), accepted.string("hostId") == host.hostID,
              let proof = accepted.bytes("proof", count: 32), keys.verify("host", proof),
              let hostSignature = accepted.bytes("signature", count: RemotePqV3.signatureBytes),
              hostSigner.isValidSignature(hostSignature, for: try message(client: false)) else { throw RemoteSealError.authentication }
        return RemoteSealedConnection(wire: wire, host: host, phoneID: identity.id, keys: keys, hybrid: true, version: 3,
                                      reattach: RemoteReattach.derive(confirmation: keys.confirmation, salt: keys.salt))
    }

    /// The four signed upgrade stages on this fresh version 2 session, before any other call, as the Mac's reserved control
    /// procedure (pq-admission.ts). Returns once the binding is committed, or once a Mac that answers the offer with an
    /// error has left a pairing with no binding on version 2; a pending binding never goes back to it.
    func upgrade(_ admission: RemotePqPhoneAdmission) async throws {
        enum Reply { case answer(JSONValue), refused(RemoteError) }
        func checked<T>(_ step: () throws -> T) throws -> T {
            do { return try step() } catch let error as RemoteSealError { throw error } catch { throw RemoteSealError.authentication }
        }
        func control(_ frame: some Encodable) async throws -> Reply {
            let id = UUID().uuidString.lowercased(), path = RemotePqPhoneAdmission.controlPath
            let payload = try RemoteJSON.decoder.decode(JSONValue.self, from: RemoteJSON.encoder.encode(frame))
            try await send(ch: "rpc", id: id, dir: "req", path: path,
                           payload: ["ch": "rpc", "id": .string(id), "dir": "req", "path": .string(path), "payload": payload])
            let reply = try await receive()
            guard reply.ch == "rpc", reply.id == id, reply.dir == "res" else { throw RemoteSealError.malformed }
            if let error = reply.payload["error"] {
                return .refused(RemoteError(code: error["code"]?.string, message: error["message"]?.text ?? "Your Mac couldn't run that."))
            }
            return .answer(reply.payload["payload"] ?? .null)
        }
        /// The Mac's pairing is bound to a post-quantum key this phone no longer has (its Keychain item was lost): only
        /// pairing again moves it, so that is said once, as for a pairing the Mac dropped.
        func lost(_ refusal: RemoteError) -> Bool { refusal.isPairingRequired }
        /// A refusal once a binding exists: the relay's limit is only that, tried again on the next connection; anything
        /// else would leave this pairing on version 2, which it never goes back to.
        func bound(_ refusal: RemoteError) -> any Error {
            if lost(refusal) { return RemoteSealError.revoked }
            return refusal.code == "RATE_LIMITED" ? refusal : RemoteSealError.downgraded
        }
        func decoded<T: Decodable>(_ value: JSONValue) throws -> T {
            do { return try RemoteJSON.decoder.decode(T.self, from: RemoteJSON.encoder.encode(value)) } catch { throw RemoteSealError.malformed }
        }
        let offer: RemotePqPhoneAdmission.OfferFrame
        do { offer = try admission.offer() } catch {
            // Nothing has gone to the Mac: a pairing that can't make an offer stays as it was, unless it already has a binding.
            guard try checked({ try admission.legacyAllowed() }) else { throw RemoteSealError.authentication }
            return
        }
        let accepted: JSONValue
        switch try await control(offer) {
        case .answer(let value): accepted = value
        case .refused(let refusal):
            guard !lost(refusal), try checked({ try admission.legacyAllowed() }) else { throw bound(refusal) }
            return
        }
        let ack = try checked { try admission.accept(decoded(accepted)) }
        switch try await control(ack) {
        case .answer(let committed): _ = try checked { try admission.commit(decoded(committed)) }
        case .refused(let refusal): throw bound(refusal)
        }
    }

    /// The name a hello carries: whole characters up to 64 UTF-16 units, the name the Mac keeps (`deviceLabel`), so at most
    /// 192 UTF-8 bytes and a hybrid hello stays far under the 4096-byte handshake bound however long its characters are.
    static func helloName(_ name: String) -> String {
        var kept = "", units = 0
        for character in name {
            units += character.utf16.count
            guard units <= 64 else { break }
            kept.append(character)
        }
        return kept
    }
    private func aad(_ ch: String, _ id: String, _ dir: String, _ path: String, role: String) throws -> Data {
        try remoteSealedAAD(version: version, hostID: host.hostID, phoneID: phoneID, accountID: host.accountID,
                            role: role, ch: ch, id: id, dir: dir, path: path)
    }
    private func nonce(_ counter: UInt64) throws -> ChaChaPoly.Nonce {
        var bytes = Data(repeating: 0, count: 4)
        var number = counter.bigEndian
        withUnsafeBytes(of: &number) { bytes.append(contentsOf: $0) }
        return try ChaChaPoly.Nonce(data: bytes)
    }
    func send(ch: String, id: String, dir: String, path: String, payload: JSONValue) async throws {
        try Task.checkCancellation()
        guard !retired else { throw RemoteSealError.unavailable }
        guard sent < .max else { throw RemoteSealError.authentication }
        let body = try RemoteJSON.encoder.encode(payload)
        let box = try ChaChaPoly.seal(body, using: sendKey, nonce: nonce(sent), authenticating: aad(ch, id, dir, path, role: "client"))
        let frame = Data(box.ciphertext) + Data(box.tag)
        let outer = RemoteWireHeader(ch: ch, id: id, dir: dir, path: path, frame: frame.base64URL)
        let encoded = try RemoteJSON.encoder.encode(outer)
        sent += 1
        let previous = sending, wire = wire
        let write = Task {
            if let previous { try await previous.value }
            do {
                try await wire.send(encoded)
            } catch {
                wire.close()
                throw error
            }
        }
        sending = write
        try await write.value
    }
    func receive() async throws -> (ch: String, id: String, dir: String, path: String, payload: JSONValue) {
        let data = try await wire.receive()
        let outer = try RemoteJSON.decoder.decode(RemoteWireHeader.self, from: data)
        guard (outer.ch == "rpc" || outer.ch == "ws"), let bytes = Data(base64URL: outer.frame), bytes.count >= 16 else { throw RemoteSealError.malformed }
        let box = try ChaChaPoly.SealedBox(nonce: nonce(received), ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let opened: Data
        do { opened = try ChaChaPoly.open(box, using: receiveKey, authenticating: aad(outer.ch, outer.id, outer.dir, outer.path, role: "host")) }
        catch { throw RemoteSealError.authentication }
        guard received < .max else { throw RemoteSealError.authentication }
        received += 1
        let payload = try RemoteJSON.decoder.decode(JSONValue.self, from: opened)
        guard payload["ch"]?.string == outer.ch, payload["id"]?.string == outer.id,
              payload["dir"]?.string == outer.dir, payload["path"]?.string == outer.path else { throw RemoteSealError.authentication }
        return (outer.ch, outer.id, outer.dir, outer.path, payload)
    }
    func close() { wire.close() }
}

public final class RemoteSealedSocketTransport: RemoteSocketTransport {
    private let connection: RemoteSealedConnection
    private let id: String
    private let path: String
    init(connection: RemoteSealedConnection, id: String, path: String) {
        self.connection = connection; self.id = id; self.path = path
    }
    public func receive() async throws -> String {
        while true {
            let frame = try await RemoteControl.sealed { try await connection.receive() }
            guard frame.ch == "ws", frame.id == id, frame.path == path else { throw RemoteSealError.authentication }
            if frame.dir == "close" {
                throw RemoteError.streamClosed(code: frame.payload["code"]?.int, reason: frame.payload["reason"]?.string) ?? RemoteSealError.unavailable
            }
            guard frame.dir == "frame", let value = frame.payload["payload"] else { continue }
            return String(decoding: try RemoteJSON.encoder.encode(value), as: UTF8.self)
        }
    }
    public func send(_ text: String) async throws {
        let value = try RemoteJSON.decoder.decode(JSONValue.self, from: Data(text.utf8))
        try await RemoteControl.sealed {
            try await connection.send(ch: "ws", id: id, dir: "frame", path: path,
                                      payload: ["ch": "ws", "id": .string(id), "dir": "frame", "path": .string(path), "payload": value])
        }
    }
    public func close() { Task { await connection.close() } }
}

extension RemoteHost {
    /// Paired with this phone only, without an Aux account: not one of the account's Macs.
    public var isLocal: Bool { RemoteControl.isLocalHost(id) }
}

extension RemoteControl {
    /// Whose Macs these are, as the app scopes what it keeps for them: the Aux account signed in, else `local`, the
    /// Macs paired with this phone only.
    public var account: String { user?.id ?? Self.localAccount }
    public static let localAccount = "local"
    static let localPrefix = "local:"
    /// The id the app knows a Mac paired with this phone only by. It can't be a relay host id, and never goes to the relay.
    public static func localHostID(_ macHostID: String) -> String { localPrefix + macHostID }
    public static func isLocalHost(_ id: String) -> Bool { id.hasPrefix(localPrefix) }

    public func pairedPrivateHost(_ cloudHostID: String) throws -> RemotePairedHost? {
        try pairStore.pairedHost(cloudHostID)
    }

    /// The Macs this phone paired with on its own, under the ids the app knows them by.
    public func localPairedHosts() throws -> [RemotePairedHost] { try pairStore.localHosts() }

    /// Forgets a Mac paired with this phone only. The Mac keeps its side until it's removed there (Settings › Developers).
    public func forgetLocalPairing(_ id: String) throws {
        guard Self.isLocalHost(id) else { return }
        try pairStore.forget(id)
        closeChannels(host: id)
        routes[id] = nil
        directRouteState[id] = nil
        bonjourPreferred[id] = nil
    }

    /// Seals this phone's pairing identity, the one its pairing hello sends, for the Mac the invitation names. Scanning the
    /// same code again sends the same `k`, so the Mac takes the two requests as one and the invitation stays open.
    func pairingSignIn(_ invitation: RemotePairingInvitation, name: String) throws -> RemotePairingSignIn {
        let identity = try pairStore.identity()
        return try RemotePairingSignIn(invitation: invitation, deviceID: identity.id,
                                       phonePub: identity.key.publicKey.x963Representation, name: name,
                                       k: PairingProofs.shared.k(for: invitation))
    }

    /// Pairs with the Mac an invitation names: on its private network when this phone is there, else through the relay,
    /// which carries the same handshake and can't read it, change it or pair anything itself.
    public func pairPrivateConnection(_ invitation: RemotePairingInvitation, cloudHostID: String, phoneName: String) async throws {
        guard user != nil else { throw RemoteError.signedOut }
        guard invitation.relayHostID == cloudHostID else { throw RemoteSealError.wrongHost }
        let candidate = RemotePairedHost(hostID: invitation.hostID, hostName: invitation.hostName, relayHostID: cloudHostID,
                                         accountID: invitation.accountID, publicKey: invitation.publicKey,
                                         addresses: invitation.addresses, port: invitation.port,
                                         tailscaleServeURL: invitation.tailscaleServeURL)
        let identity = try pairStore.identity()
        if try await pairDirect(candidate, identity: identity, secret: invitation.secret, phoneName: phoneName) { return }
        // The Mac isn't on this network, or nothing there took the pairing as far as this phone's proof. Until that proof
        // goes out the Mac has asked nobody, so the same handshake can still go through the relay.
        let request = try await socketRequest(path: "remote/hosts/\(cloudHostID)/v2", timeout: Self.relayPairingTimeout + 10)
        let hybrid: Bool
        do {
            hybrid = try await Self.pair(over: relayWire(request), with: candidate, identity: identity,
                                         secret: invitation.secret, custody: pairStore.pq, name: phoneName)
        } catch RemotePairingError.unreachable {
            // A refused upgrade carries no reason. The account's list of Macs says whether this one is off or away.
            let why = await whyRelayRefused(host: cloudHostID)
            throw why.isHostUnavailable || why.isSignedOut ? why : RemotePairingError.unreachable
        }
        try pairStore.save(candidate.after(hybridSession: hybrid))
        closeChannels(host: cloudHostID)
        var state = directRouteState[cloudHostID] ?? RemoteDirectRouteState()
        state.failed(at: .now)
        directRouteState[cloudHostID] = state
        routes[cloudHostID] = .sealedRelay
    }

    /// Pairs with this Mac only, with no Aux account on either side: on the Mac's own network, never through the relay,
    /// with a hello that says so (`scope: local`). Signed in or not, the account's pairings are left as they are.
    /// → the id the app knows the Mac by from now on, `local:<hostID>`.
    @discardableResult
    public func pairLocalConnection(_ invitation: RemotePairingInvitation, phoneName: String) async throws -> String {
        let id = Self.localHostID(invitation.hostID)
        let candidate = RemotePairedHost(hostID: invitation.hostID, hostName: invitation.hostName, relayHostID: id,
                                         accountID: invitation.accountID, publicKey: invitation.publicKey,
                                         addresses: invitation.addresses, port: invitation.port, scope: RemotePairedHost.localScope,
                                         tailscaleServeURL: invitation.tailscaleServeURL)
        guard try await pairDirect(candidate, identity: try pairStore.identity(), secret: invitation.secret, phoneName: phoneName) else {
            throw RemoteError.localUnreachable
        }
        return id
    }

    /// The pairing handshake on the Mac's private network: the addresses this phone can reach there, then Bonjour.
    /// → whether it paired. A refusal or an answer to the pairing throws, since the invitation is spent then.
    private func pairDirect(_ candidate: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                            secret: Data, phoneName: String) async throws -> Bool {
        let id = candidate.relayHostID
        let pairDeadline = Date().addingTimeInterval(30), reach = await RemoteLocalReach.current()
        func attempt(_ wire: RemoteTCP, start: TimeInterval) async throws -> Bool {
            do {
                try await wire.start(timeout: min(start, max(0.1, pairDeadline.timeIntervalSinceNow)))
                let connection = try await RemoteSealedConnection.open(wire: wire, host: candidate, identity: identity,
                                                                        secret: secret, custody: pairStore.pq, name: phoneName, timeout: 125)
                await connection.close()
                try pairStore.save(candidate.after(hybridSession: connection.hybrid))
                closeChannels(host: id)
                routes[id] = .privateNetwork
                return true
            } catch let error as RemoteSealError where error.stopsFallback {
                wire.close(); throw error
            } catch let error as RemotePairingError {
                wire.close(); throw error
            } catch {
                wire.close()
                return false
            }
        }
        for (index, address) in reach.reachable(candidate.addresses).prefix(3).enumerated() {
            if Date() >= pairDeadline { break }
            // The first attempt leaves time for iOS's first local-network permission prompt.
            if try await attempt(RemoteTCP(host: address, port: candidate.port), start: index == 0 ? 15 : 3) {
                var state = directRouteState[id] ?? RemoteDirectRouteState()
                state.succeeded(address: address, at: .now)
                directRouteState[id] = state
                return true
            }
        }
        if let tsURL = candidate.tailscaleServeURL, (reach.tunnel || reach.lan), pairDeadline.timeIntervalSinceNow > 2 {
            let wire = RemoteTailscaleServeWire(url: tsURL, session: session, timeout: min(4, max(0.5, pairDeadline.timeIntervalSinceNow)))
            do {
                let connection = try await RemoteSealedConnection.open(wire: wire, host: candidate, identity: identity,
                                                                       secret: secret, custody: pairStore.pq, name: phoneName,
                                                                       timeout: 125, helloWithin: 4)
                await connection.close()
                try pairStore.save(candidate.after(hybridSession: connection.hybrid))
                closeChannels(host: id)
                routes[id] = .tailscaleServe
                return true
            } catch let error as RemoteSealError where error.stopsFallback {
                wire.close(); throw error
            } catch let error as RemotePairingError {
                wire.close(); throw error
            } catch {
                wire.close()
            }
        }
        if reach.lan, pairDeadline.timeIntervalSinceNow > 3,
           let endpoint = await RemoteBonjour.find(hostID: candidate.hostID, timeout: min(3, pairDeadline.timeIntervalSinceNow)),
           try await attempt(RemoteTCP(endpoint: endpoint), start: 3) {
            bonjourPreferred[id] = endpoint
            return true
        }
        return false
    }

    /// The Mac's hello comes at once; its welcome waits for the person, up to about 130 s (direct-runtime.ts).
    static let relayHelloTimeout: TimeInterval = 15, relayPairingTimeout: TimeInterval = 150

    /// The pairing handshake over one relay channel, with each way it can end in words for the person. → whether it was hybrid.
    @discardableResult
    static func pair(over wire: any RemoteWire, with host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                     secret: Data, custody: RemotePqPhoneCustody, name: String, timeout: TimeInterval = relayPairingTimeout,
                     helloWithin: TimeInterval = relayHelloTimeout) async throws -> Bool {
        defer { wire.close() }
        do {
            let connection = try await RemoteSealedConnection.open(wire: wire, host: host, identity: identity, secret: secret, custody: custody,
                                                                    name: name, timeout: timeout, helloWithin: helloWithin)
            await connection.close()
            return connection.hybrid
        } catch let error as RemotePairingError {
            throw error
        } catch let error as RemoteSealError {
            throw error
        } catch let closed as RemoteRelayClosed {
            // Before the proof: the relay's limit, or the Mac turning the hello away because no code is showing.
            if let ended = RemotePairingError(relayClose: closed.reason) { throw ended }
            throw closed.reason == "RATE_LIMITED" ? RemoteError(code: "RATE_LIMITED", status: 429, message: "Too many new streams. Try again in a minute.") : RemotePairingError.unreachable
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw RemotePairingError.unreachable
        }
    }

    /// Resumes this phone's pairing through the relay. The Mac ends a channel it won't admit, which the relay passes on
    /// as `host disconnected`; a Mac that restarts or loses its link mid-handshake ends one the same way. So one such
    /// close is tried again on a fresh channel. Only an explicit relay rejection confirms the pairing is gone.
    static func resume(_ host: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey), custody: RemotePqPhoneCustody,
                       timeout: TimeInterval = 12, wire open: @Sendable () async throws -> any RemoteWire) async throws -> RemoteSealedConnection {
        var refused = false
        while true {
            let wire = try await open()
            do {
                return try await withTaskCancellationHandler {
                    try Task.checkCancellation()
                    return try await RemoteSealedConnection.resume(wire: wire, host: host, identity: identity, custody: custody, timeout: timeout)
                } onCancel: { wire.close() }
            } catch let closed as RemoteRelayClosed where closed.reason == RemoteRelayClosed.notPaired {
                wire.close()
                throw RemoteSealError.revoked
            } catch let closed as RemoteRelayClosed where closed.reason == RemoteRelayClosed.hostDisconnected {
                // Even twice, a silent hang-up cannot distinguish an old Mac from a restarting one.
                wire.close()
                if refused { throw RemoteSealError.unconfirmedPairing }
                refused = true
            } catch {
                wire.close()
                throw error
            }
        }
    }

    /// One step of an admitted sealed session. A wire that fails under it is the Mac gone, in the relay's own words
    /// for that, and never the system's error text.
    static func sealed<T: Sendable>(_ step: @Sendable () async throws -> T) async throws -> T {
        do { return try await step() } catch {
            throw sealedFailure(error) ?? RemoteError(code: "HOST_DISCONNECTED", status: 502, message: "The host disconnected.")
        }
    }

    /// The errors of a sealed session that already say what happened.
    static func sealedFailure(_ error: any Error) -> (any Error)? {
        if error is RemoteError || error is RemoteSealError || error is CancellationError { return error }
        if Task.isCancelled { return CancellationError() }
        if let closed = error as? RemoteRelayClosed {
            switch closed.reason {
            case "signed out": return RemoteError.signedOut
            case RemoteRelayClosed.notPaired: return RemoteSealError.revoked
            case "RATE_LIMITED": return RemoteError(code: "RATE_LIMITED", status: 429, message: "Too many new streams. Try again in a minute.")
            // The relay's bound on calls through one channel (relay-hub.ts): what was in flight may have run, so it isn't sent again.
            case "stream overloaded": return RemoteError(code: "STREAM_OVERLOADED", status: 503, message: "Too much was going to your Mac at once. Try again.")
            default: return nil
            }
        }
        return error is DecodingError ? RemoteSealError.malformed : nil
    }

    /// What a call waiting on a sealed session that ended is told: what ended it, in the relay's words, or that the Mac went.
    static func sealedError(_ error: any Error) -> any Error {
        if let known = sealedFailure(error), (known as? RemoteSealError) != .unavailable { return known }
        return RemoteError(code: "HOST_DISCONNECTED", status: 502, message: "The host disconnected.")
    }

    /// Why the relay wouldn't open a sealed channel, as its plain path would have said it: a refused upgrade carries no reason.
    private func whyRelayRefused(host cloudHostID: String) async -> RemoteError {
        let found: RemoteHost?
        do { found = try await hosts().first { $0.id == cloudHostID } } catch { return error as? RemoteError ?? .network }
        switch found?.state {
        case nil: return RemoteError(code: "HOST_FORBIDDEN", status: 403, message: "That Mac is not on your Aux account.")
        case .disabled: return RemoteError(code: "HOST_DISABLED", status: 403, message: "Remote Control is off on that Mac.")
        case .offline: return RemoteError(code: "HOST_OFFLINE", status: 503, message: "The remote host is offline.")
        case .online: return RemoteError(code: "RELAY_UNAVAILABLE", status: 503, message: "Couldn't open a sealed session through the relay.")
        }
    }

    /// A new sealed connection to `host` on its best route: its own network and its tailnet race, and the relay joins
    /// shortly after (RemoteRouteRace). `reattach` gives the parked session to continue, taken by the first route whose
    /// transport opens; without one, or when the Mac refuses it, each route makes a full handshake.
    func fastestConnection(host: String, reattach: RemoteReattachSource? = nil) async throws -> RemoteSealedConnection? {
        guard let paired = try pairStore.pairedHost(host) else { return nil }
        // A Mac paired with this phone only is reached on its own network or not at all.
        if paired.isLocal { return try await privateConnection(host: host, reattach: reattach) }
        let epoch = channelEpoch(for: host)
        let discovery = directProbes[host] != nil || (directRouteState[host]?.mayAttempt(at: .now) ?? true)
        guard discovery else { return try await privateConnection(host: host, relayOnly: true, reattach: reattach) }
        let connection = try await Self.raceSealedRoutes(direct: {
            try await self.privateConnection(host: host, upgrading: true, reattach: reattach)
        }, relay: {
            try await self.privateConnection(host: host, relayOnly: true, reattach: reattach)
        })
        guard channelEpoch(for: host) == epoch else {
            await connection?.close()
            throw CancellationError()
        }
        if let connection { routes[host] = connection.protection }
        return connection
    }

    /// The Mac's direct routes against the relay. The relay waits `headStart`, since a nearby Mac usually answers in that
    /// time, or starts as soon as the direct routes have nothing.
    static func raceSealedRoutes(
        headStart: Duration = RemoteRouteRace.relayHeadStart,
        direct: @escaping @Sendable () async throws -> RemoteSealedConnection?,
        relay: @escaping @Sendable () async throws -> RemoteSealedConnection?
    ) async throws -> RemoteSealedConnection? {
        enum Event: Sendable { case direct(RemoteSealedConnection?), relay(RemoteSealedConnection?), directFailed(any Error), relayFailed(any Error), due }
        return try await withThrowingTaskGroup(of: Event.self) { group in
            group.addTask { do { return .direct(try await direct()) } catch { return .directFailed(error) } }
            group.addTask {
                try? await Task.sleep(for: headStart)
                return .due
            }
            var relayStarted = false
            func startRelay() {
                guard !relayStarted else { return }
                relayStarted = true
                group.addTask { do { return .relay(try await relay()) } catch { return .relayFailed(error) } }
            }
            var winner: RemoteSealedConnection?
            var failure: (any Error)?
            func failed(_ error: any Error) {
                // A successful route still wins. A later transport failure cannot overrule an explicit refusal.
                if let failure, Self.needsPairing(failure) { return }
                if failure == nil || (error as? RemoteError) != RemotePreviewByteStream.directUnavailable { failure = error }
            }
            while let event = try await group.next() {
                switch event {
                case .direct(let connection?), .relay(let connection?):
                    if winner == nil && !Task.isCancelled {
                        winner = connection
                        group.cancelAll()
                    } else {
                        await connection.close()
                    }
                case .direct(nil):
                    if winner == nil { startRelay() }
                case .relay(nil): break
                case .directFailed(let error):
                    failed(error)
                    if winner == nil { startRelay() }
                case .relayFailed(let error): failed(error)
                case .due:
                    if winner == nil { startRelay() }
                }
            }
            if Task.isCancelled {
                await winner?.close()
                throw CancellationError()
            }
            if let winner { return winner }
            if let failure { throw failure }
            return nil
        }
    }

    /// A sealed connection to `cloudHostID` on a direct route, or through the relay. Every version 3 session it makes is
    /// the one the Mac keeps for a reattach from then on (it keeps one per phone), so it is noted as this Mac's newest.
    func privateConnection(host cloudHostID: String, directOnly: Bool = false, upgrading: Bool = false, relayOnly: Bool = false,
                           lanOnly: Bool = false, reattach: RemoteReattachSource? = nil) async throws -> RemoteSealedConnection? {
        let connection = try await openPrivateConnection(host: cloudHostID, directOnly: directOnly, upgrading: upgrading, relayOnly: relayOnly,
                                                         lanOnly: lanOnly, reattach: reattach)
        if let sid = connection?.reattachKey?.sid { newestSessions[cloudHostID] = sid }
        return connection
    }

    /// The Mac refused a reattach, or its transport failed under it: a full handshake follows on a fresh transport.
    private struct ReattachRefused: Error {}

    /// What every direct attempt of one connection shares: the pairing it was asked under, and how to tell it still holds.
    private struct DirectDial: Sendable {
        let host: String
        let paired: RemotePairedHost
        let identity: (id: String, key: P256.KeyAgreement.PrivateKey)
        let custody: RemotePqPhoneCustody
        let epoch: (global: Int, host: Int)
        let account: String?
        let local: Bool
        let reattach: RemoteReattachSource?
    }

    /// Throws unless the connection is still wanted: not cancelled, the same Mac's channels, account and pairing.
    private func checkCurrent(_ dial: DirectDial) throws {
        try Task.checkCancellation()
        guard channelEpoch(for: dial.host) == dial.epoch, dial.local || user?.id == dial.account, let current = try? pairStore.pairedHost(dial.host),
              current.hostID == dial.paired.hostID, current.publicKey == dial.paired.publicKey else {
            throw CancellationError()
        }
    }

    /// One direct route: the parked session continued when there is a ticket for it once the transport opens, else (or
    /// after the Mac refuses it, on a fresh transport) a full handshake. Nil when the route fails.
    private func dialDirect(_ dial: DirectDial, _ target: RemoteDirectProbe.Target, deadline: Date) async throws -> RemoteSealedConnection? {
        var reattaching = dial.reattach != nil
        while true {
            let wire: any RemoteWire = switch target {
            case .address(let address): RemoteTCP(host: address, port: dial.paired.port)
            case .tailscaleServe(let url): RemoteTailscaleServeWire(url: url, session: session, timeout: max(1.5, min(3, deadline.timeIntervalSinceNow)))
            case .bonjour(let endpoint): RemoteTCP(endpoint: endpoint)
            }
            let startTimeout = min(1.5, max(0.1, deadline.timeIntervalSinceNow))
            do {
                try checkCurrent(dial)
                let connection = try await withTaskCancellationHandler {
                    if let tcp = wire as? RemoteTCP {
                        try await tcp.start(timeout: startTimeout)
                    }
                    try Task.checkCancellation()
                    if reattaching, let ticket = await dial.reattach?.take() {
                        do { return try await RemoteSealedConnection.reattach(wire: wire, ticket: ticket) } catch {
                            if Task.isCancelled { throw CancellationError() }
                            throw ReattachRefused()
                        }
                    }
                    let handshakeTimeout = max(0.1, min(4, deadline.timeIntervalSinceNow))
                    return try await RemoteSealedConnection.resume(wire: wire, host: dial.paired, identity: dial.identity, custody: dial.custody,
                                                                    timeout: handshakeTimeout)
                } onCancel: { wire.close() }
                try checkCurrent(dial)
                rememberHybrid(connection, id: dial.host, paired: dial.paired)
                return connection
            } catch is ReattachRefused {
                wire.close()
                try checkCurrent(dial)
                reattaching = false
            } catch {
                wire.close()
                try checkCurrent(dial)
                if (error as? RemoteSealError)?.stopsFallback == true { throw error }
                return nil
            }
        }
    }

    private func openPrivateConnection(host cloudHostID: String, directOnly: Bool, upgrading: Bool, relayOnly: Bool, lanOnly: Bool,
                                       reattach: RemoteReattachSource?) async throws -> RemoteSealedConnection? {
        // A Mac paired with this phone only needs no Aux sign-in: its pairing is the whole of its trust.
        let local = Self.isLocalHost(cloudHostID), account = user?.id
        guard local || account != nil else { throw RemoteError.signedOut }
        guard let paired = try pairStore.pairedHost(cloudHostID) else { return nil }
        let identity = try pairStore.identity()
        let dial = DirectDial(host: cloudHostID, paired: paired, identity: identity, custody: pairStore.pq, epoch: channelEpoch(for: cloudHostID),
                              account: account, local: local, reattach: reattach)
        func isCurrent() throws { try checkCurrent(dial) }
        func openDirect(_ target: RemoteDirectProbe.Target, deadline: Date) async throws -> RemoteSealedConnection? {
            try await dialDirect(dial, target, deadline: deadline)
        }
        if !relayOnly {
            let explicitPreview = directOnly && !upgrading
            // A shared probe can settle on any route, so a look for the shared network alone makes its own.
            if !explicitPreview, !lanOnly, let probe = directProbes[cloudHostID] {
                if let target = try await probe.result(),
                   let connection = try await openDirect(target, deadline: .now.addingTimeInterval(4)) {
                    return connection
                }
            } else {
                var state = directRouteState[cloudHostID] ?? RemoteDirectRouteState()
                // With no relay to fall back on, a Mac paired with this phone only is always looked for on its network.
                if explicitPreview || local || state.reserveProbe(at: .now) {
                    let probe = explicitPreview || lanOnly ? nil : RemoteDirectProbe()
                    if !explicitPreview { directRouteState[cloudHostID] = state }
                    if let probe { directProbes[cloudHostID] = probe }
                    defer { if let probe, directProbes[cloudHostID] === probe { directProbes[cloudHostID] = nil } }
                    do {
                        let reach = await RemoteLocalReach.current()
                        try isCurrent()
                        let deadline = Date.now.addingTimeInterval(7)
                        var candidates = state.candidates(reach.reachable(paired.addresses)).map(RemoteDirectProbe.Target.address)
                        if let tsURL = paired.tailscaleServeURL, reach.tunnel || reach.lan {
                            candidates.append(.tailscaleServe(tsURL))
                        }
                        if reach.lan, let endpoint = bonjourPreferred[cloudHostID] { candidates.insert(.bonjour(endpoint), at: 0) }
                        if lanOnly { candidates.removeAll { $0.path != .lan } }
                        var found: (RemoteDirectProbe.Target, RemoteSealedConnection)? = try await RemoteRouteRace.first(
                            RemoteRouteRace.groups(candidates),
                            attempt: { (target: RemoteDirectProbe.Target) async throws -> RemoteSealedConnection? in
                                guard deadline > .now else { return nil }
                                let connection = try await self.dialDirect(dial, target, deadline: deadline)
                                if connection == nil, case .bonjour(let endpoint) = target { await self.forgetBonjour(endpoint, host: cloudHostID) }
                                return connection
                            }, discard: { (late: RemoteSealedConnection) in await late.close() })
                        if found == nil, reach.lan, deadline.timeIntervalSinceNow > 1.5,
                           let endpoint = await RemoteBonjour.find(hostID: paired.hostID),
                           let connection = try await openDirect(.bonjour(endpoint), deadline: deadline) {
                            found = (.bonjour(endpoint), connection)
                        }
                        if let (target, connection) = found {
                            switch target {
                            case .address(let address): state.succeeded(address: address, at: .now)
                            case .tailscaleServe: state.succeeded(address: nil, at: .now)
                            case .bonjour(let endpoint):
                                state.succeeded(address: nil, at: .now)
                                bonjourPreferred[cloudHostID] = endpoint
                            }
                            directRouteState[cloudHostID] = state
                            routes[cloudHostID] = connection.protection
                            await probe?.finish(.success(target))
                            do { try isCurrent() } catch {
                                await connection.close()
                                throw error
                            }
                            // Seen on this network: the shared channel, if it is on a worse route, moves here.
                            if target.path == .lan, let channel = rpcChannels[cloudHostID], channel.path != .lan {
                                upgradeRPCChannel(host: cloudHostID, replacing: channel, trigger: .nearby)
                            }
                            return connection
                        }
                        try isCurrent()
                        if !explicitPreview, directRouteState[cloudHostID] == state {
                            state.failed(at: .now)
                            directRouteState[cloudHostID] = state
                        }
                        await probe?.finish(.success(nil))
                    } catch {
                        await probe?.finish(.failure(error))
                        throw error
                    }
                }
            }
        }
        if directOnly || upgrading { throw RemotePreviewByteStream.directUnavailable }
        guard !local else { throw RemoteError.localUnreachable }
        do {
            let connection = try await relayConnection(cloudHostID, paired: paired, identity: identity, reattach: reattach)
            do { try isCurrent() } catch {
                await connection.close()
                throw error
            }
            rememberHybrid(connection, id: cloudHostID, paired: paired)
            routes[cloudHostID] = .sealedRelay
            return connection
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if let known = Self.sealedFailure(error) { throw known }
            throw await whyRelayRefused(host: cloudHostID)
        }
    }

    private func forgetBonjour(_ endpoint: NWEndpoint, host: String) {
        if bonjourPreferred[host] == endpoint { bonjourPreferred[host] = nil }
    }

    /// A sealed session through the relay: the parked one continued when there is a ticket and the relay passes a reattach
    /// (it says so in its answer to the upgrade), else a full handshake, on the socket already open when the relay doesn't
    /// pass one, or on a fresh one after a refusal.
    private func relayConnection(_ cloudHostID: String, paired: RemotePairedHost, identity: (id: String, key: P256.KeyAgreement.PrivateKey),
                                 reattach: RemoteReattachSource?) async throws -> RemoteSealedConnection {
        let path = "remote/hosts/\(cloudHostID)/v2"
        var opened: RemoteRelayWire?
        if let reattach {
            let wire = relayWire(try await socketRequest(path: path))
            let continued: RemoteSealedConnection? = try await withTaskCancellationHandler {
                // A relay that refused the upgrade says why to the full handshake, which reads it as it always has.
                guard (try? await wire.takesReattach()) == true else {
                    opened = wire
                    return nil
                }
                guard let ticket = await reattach.take() else {
                    opened = wire
                    return nil
                }
                do { return try await RemoteSealedConnection.reattach(wire: wire, ticket: ticket) } catch {
                    wire.close()
                    if Task.isCancelled { throw CancellationError() }
                    return nil
                }
            } onCancel: { wire.close() }
            if let continued { return continued }
        }
        let first = Mutex(opened)
        return try await Self.resume(paired, identity: identity, custody: pairStore.pq) {
            if let wire = first.withLock({ value -> RemoteRelayWire? in defer { value = nil }; return value }) { return wire }
            return self.relayWire(try await self.socketRequest(path: path))
        }
    }

    /// A pairing's first hybrid session is remembered, so a P-256-only answer from that Mac is refused from then on. Only the
    /// same pairing is written; a Keychain write that fails leaves the session working, and the next hybrid one writes it.
    private func rememberHybrid(_ connection: RemoteSealedConnection, id: String, paired: RemotePairedHost) {
        guard connection.hybrid, paired.hybrid != true, let current = try? pairStore.pairedHost(id),
              current.hostID == paired.hostID, current.publicKey == paired.publicKey, current.hybrid != true else { return }
        try? pairStore.save(current.after(hybridSession: true))
    }

    /// Persists a discovered Tailscale Serve URL onto the paired host record and resets direct-route backoff.
    func rememberTailscaleServeURL(_ url: URL, for host: String) {
        guard let current = try? pairStore.pairedHost(host),
              let updated = current.withTailscaleServeURL(url),
              (try? pairStore.save(updated)) != nil else { return }
        let preferred = directRouteState[host]?.preferred.flatMap { updated.addresses.contains($0) ? $0 : nil }
        directRouteState[host] = RemoteDirectRouteState(preferred: preferred)
        if let channel = rpcChannels[host], channel.path != .lan {
            upgradeRPCChannel(host: host, replacing: channel, trigger: .addressesChanged)
        }
    }

    func privateCall(_ procedure: String, host: String, input: JSONValue, deadline: Duration? = nil) async throws -> JSONValue? {
        let epoch = channelEpoch(for: host)
        guard let channel = try await rpcChannel(host: host) else { return nil }
        // Read once the channel is open: opening it may have marked the pairing hybrid, which is no change of pairing.
        let previous = procedure == "remoteControl.status" ? try pairStore.pairedHost(host) : nil
        // No answer means a connection that died without saying so. A read gives up soon and is asked again elsewhere;
        // anything else waits as long as the relay's own route would (190 s) before it's reported as maybe run.
        let response = try await channel.call(procedure, input: input,
                                              deadline: deadline ?? (Self.isReadCall(procedure, input: input) ? .seconds(25) : .seconds(190)))
        if previous != nil, channelEpoch(for: host) == epoch, let offered = try? Self.features(fromStatus: response) {
            noteFeatures(offered, host: host)
        }
        if let previous, channelEpoch(for: host) == epoch, let refreshed = previous.withStatusAddresses(response),
           (try? pairStore.pairedHost(host)) == previous, (try? pairStore.save(refreshed)) != nil {
            // Give the changed addresses a fresh attempt. Calls already on the sealed relay finish there.
            let preferred = directRouteState[host]?.preferred.flatMap { refreshed.addresses.contains($0) ? $0 : nil }
            directRouteState[host] = RemoteDirectRouteState(preferred: preferred)
            if channel.path != .lan { upgradeRPCChannel(host: host, replacing: channel, trigger: .addressesChanged) }
        }
        return response
    }

    /// A stream on the Mac's shared call channel, so following a chat or the list costs no handshake and no relay channel of
    /// its own. A channel already holding its share of streams, or a relay that has had its share of opens this minute,
    /// sends the next to a connection of its own.
    func sharedStream(host: String, path: String) async throws -> (any RemoteSocketTransport)? {
        guard let channel = try await rpcChannel(host: host) else { return nil }
        let viaRelay = channel.route == .sealedRelay
        if !viaRelay || relayStreamOpens[host, default: RelayStreamOpens()].sharedChannelHasRoom() {
            // Counted before it goes, so opens racing each other don't all see room.
            if viaRelay { relayStreamOpens[host, default: RelayStreamOpens()].record() }
            do {
                return try await channel.openStream(path: path)
            } catch let error as RemoteError where error == RemoteSealedChannel.notSent {}
        }
        return try await privateSocket(host: host, path: path)
    }

    func privateSocket(host: String, path: String, directOnly: Bool = false) async throws -> (any RemoteSocketTransport)? {
        let connection = if directOnly { try await privateConnection(host: host, directOnly: true) }
            else { try await fastestConnection(host: host) }
        guard let connection else { return nil }
        if connection.protection == .sealedRelay { relayStreamOpens[host, default: RelayStreamOpens()].record() }
        let id = UUID().uuidString.lowercased()
        do {
            try await Self.sealed {
                try await connection.send(ch: "ws", id: id, dir: "open", path: path,
                                          payload: ["ch": "ws", "id": .string(id), "dir": "open", "path": .string(path)])
            }
        } catch {
            await connection.close()
            throw error
        }
        return RemoteSealedSocketTransport(connection: connection, id: id, path: path)
    }
}
