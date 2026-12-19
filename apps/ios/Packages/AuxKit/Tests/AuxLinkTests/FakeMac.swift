import CryptoKit
import Foundation
import Network
import Synchronization
@testable import AuxLink

/// A Mac-role Aux Link peer on loopback, built on `LinkHandshakeResponder`, that answers each request
/// from a script. It lets tests drive a real `LinkClient` over TCP without the Node dev server.
final class FakeMac: Sendable {
    struct Request: Sendable {
        let id: Int
        let method: String
        let params: Data

        func string(_ key: String) -> String? {
            (try? JSONSerialization.jsonObject(with: params) as? [String: Any])?[key] as? String
        }
    }

    enum Reply: Sendable {
        /// One JSON message, sealed and framed as is.
        case send(String)
        /// Closes the connection once the replies before it have had time to go out.
        case drop
    }

    typealias Script = @Sendable (Request) -> [Reply]?

    let macID = "fake-mac"
    let staticKey = P256.KeyAgreement.PrivateKey()
    let secret = Data.random(count: 32)
    let capabilities: [String]
    let port: UInt16

    private let listener: NWListener
    private let script: Script
    private let knownPhones = Mutex<Set<Data>>([])
    private let sockets = Mutex<[LinkSocket]>([])
    private let received = Mutex<[Request]>([])

    var requests: [Request] { received.withLock { $0 } }

    var invitation: PairingInvitation {
        PairingInvitation(macID: macID, macName: "Fake Mac", macPublicKey: staticKey.publicKey.x963Representation, secret: secret, hosts: ["127.0.0.1"], port: port)
    }

    /// `script` returns the replies to a request, or nil for the defaults: `{}` for `ping` and
    /// `state.subscribe`, an empty snapshot for `state.snapshot`, and `bad_request` otherwise.
    init(capabilities: [String] = ["state", "agent", "browse", "page.read"], script: @escaping Script = { _ in nil }) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        self.capabilities = capabilities
        self.script = script

        let once = LinkOnce()
        let queue = DispatchQueue(label: "fake-mac.listener")
        port = try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.claim() { continuation.resume(returning: listener.port?.rawValue ?? 0) }
                case .failed(let error):
                    if once.claim() { continuation.resume(throwing: error) }
                default:
                    break
                }
            }
            listener.newConnectionHandler = { _ in }
            listener.start(queue: queue)
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            let socket = LinkSocket(accepted: connection)
            sockets.withLock { $0.append(socket) }
            Task { await self.serve(socket) }
        }
    }

    func stop() {
        listener.cancel()
        sockets.withLock { $0.forEach { $0.cancel() } }
    }

    /// Waits for the first request with `method`.
    func request(_ method: String, within timeout: Duration = .seconds(5)) async throws -> Request {
        let deadline = ContinuousClock.now + timeout
        while true {
            if let found = requests.first(where: { $0.method == method }) { return found }
            guard ContinuousClock.now < deadline else { throw LinkError.timedOut }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    private struct FrameReader {
        let socket: LinkSocket
        var codec = LinkFrameCodec()

        mutating func next() async throws -> Data {
            while true {
                if let frame = try codec.nextFrame() { return frame }
                codec.append(try await socket.receive())
            }
        }
    }

    private func serve(_ socket: LinkSocket) async {
        do {
            try await socket.start(timeout: 5)
            var reader = FrameReader(socket: socket)
            var responder = LinkHandshakeResponder(macID: macID, staticKey: staticKey)
            responder.capabilities = capabilities
            var pending = try responder.respond(to: try await reader.next(), pairingSecret: secret, knownPhoneKeys: knownPhones.withLock { $0 })
            socket.send(try LinkFrameCodec.frame(pending.serverHello))
            let welcome = try responder.acceptAuth(try await reader.next(), pending: &pending, macName: "Fake Mac")
            knownPhones.withLock { _ = $0.insert(pending.phonePublicKey) }
            socket.send(try LinkFrameCodec.frame(welcome))

            var session = pending.session
            while true {
                let message = try JSONSerialization.jsonObject(with: try session.open(try await reader.next())) as? [String: Any]
                guard let id = message?["id"] as? Int, let method = message?["method"] as? String else { continue }
                let request = Request(id: id, method: method, params: try JSONSerialization.data(withJSONObject: message?["params"] ?? [:]))
                received.withLock { $0.append(request) }
                for reply in script(request) ?? Self.defaultReplies(to: request) {
                    switch reply {
                    case .send(let json):
                        socket.send(try LinkFrameCodec.frame(session.seal(Data(json.utf8))))
                    case .drop:
                        // Cancelling discards sends still queued in NWConnection.
                        try await Task.sleep(for: .milliseconds(100))
                        socket.cancel()
                        return
                    }
                }
            }
        } catch {
            socket.cancel()
        }
    }

    static func defaultReplies(to request: Request) -> [Reply] {
        switch request.method {
        case "ping", "state.subscribe":
            [.send(#"{"id":\#(request.id),"result":{}}"#)]
        case "state.snapshot":
            [.send(#"{"id":\#(request.id),"result":{"revision":1,"spaces":[],"pins":[],"tabs":[],"agent":{"name":"Aux","look":"ocean"},"chats":[]}}"#)]
        default:
            [.send(#"{"id":\#(request.id),"error":{"code":"bad_request","message":"Unknown method \#(request.method)."}}"#)]
        }
    }
}
